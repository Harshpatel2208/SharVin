import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import authRoutes from '../modules/auth/auth.routes';
import { adminRouter } from '../modules/admin/admin.routes';
import { publicSiteRouter, subscriptionMonthRange } from '../modules/admin/admin-features';
import { engagementRouter } from '../modules/engagement/engagement.routes';
import notificationRoutes from '../modules/notifications/notification.routes';
import { supportRouter, adminSupportRouter } from '../modules/support/support.routes';
import subscriptionRoutes from '../modules/subscriptions/subscription.routes';
import { approveFixtureSignup } from './approval-fixture';

test('approval, admin access, offers, website and feedback work in an isolated tenant', async () => {
  const db = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(db.hostname) &&
    /^sharvin_test_[a-f0-9]+$/.test(db.searchParams.get('schema') ?? ''), 'Use an isolated local test schema.');
  const previousAdmin = process.env.SHARVIN_ADMIN_USER_IDS;
  const previousEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const app = express();
  app.use(cookieParser(), express.json());
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/admin/support', adminSupportRouter);
  app.use('/api/v1/admin', adminRouter);
  app.use('/api/v1/site', publicSiteRouter);
  app.use('/api/v1/engagement', engagementRouter);
  app.use('/api/v1/notifications', notificationRoutes);
  app.use('/api/v1/support', supportRouter);
  app.use('/api/v1/subscriptions', subscriptionRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  const users: string[] = [];
  const announcements: string[] = [];
  const templates: string[] = [];
  const catalogProducts: string[] = [];
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const call = async (path: string, method = 'GET', body?: object, cookie?: string, status = 200) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
        method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }) },
        body: body && JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return { data: result.data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    };
    const password = 'FixturePassword123';
    const signup = async () => {
      const phoneNumber = String(randomInt(7_000_000_000, 10_000_000_000));
      const result = await call('/auth/signup', 'POST', { fullName: 'Admin Contract Fixture',
        businessName: 'Fixture ' + randomUUID(), businessTier: 'retailer', phoneNumber, password }, undefined, 202);
      assert.equal(result.data.status, 'PENDING_APPROVAL');
      assert.equal(result.cookie, undefined);
      const id = (await prisma.user.findUniqueOrThrow({ where: { phoneNumber }, select: { id: true } })).id;
      users.push(id);
      return { id, phoneNumber };
    };
    const admin = await signup();
    assert.equal(await approveFixtureSignup(admin.phoneNumber), admin.id);
    process.env.SHARVIN_ADMIN_USER_IDS = admin.id;
    const adminLogin = await call('/auth/login', 'POST', { identifier: admin.phoneNumber, password });
    assert.ok(adminLogin.cookie);
    const customer = await signup();
    await call('/auth/login', 'POST', { identifier: customer.phoneNumber, password }, undefined, 403);
    await call('/admin/users/' + customer.id + '/approval', 'PATCH', { status: 'APPROVED' }, adminLogin.cookie);
    const login = await call('/auth/login', 'POST', { identifier: customer.phoneNumber, password });
    assert.ok(login.cookie);
    await call('/admin/users', 'GET', undefined, login.cookie, 403);
    const ownOnboarding = (await call('/engagement/onboarding', 'GET', undefined, login.cookie)).data;
    const adminOnboarding = (await call('/admin/users/' + customer.id + '/onboarding', 'GET', undefined, adminLogin.cookie)).data;
    assert.deepEqual(adminOnboarding, ownOnboarding);
    assert.equal(adminOnboarding.steps.length, 5);
    await call('/admin/users/' + customer.id + '/onboarding', 'GET', undefined, login.cookie, 403);
    await call('/admin/users/' + randomUUID() + '/onboarding', 'GET', undefined, adminLogin.cookie, 404);
    const activityPath = '/admin/users/' + customer.id + '/activity';
    await call(activityPath, 'GET', undefined, login.cookie, 403);
    await call('/admin/users/' + randomUUID() + '/activity', 'GET', undefined, adminLogin.cookie, 404);
    const activityDay = new Date();
    activityDay.setUTCHours(0, 0, 0, 0);
    await prisma.adminActivityDay.upsert({ where: { userId_day: { userId: customer.id, day: activityDay } },
      create: { userId: customer.id, day: activityDay }, update: {} });
    const activity = (await call(activityPath, 'GET', undefined, adminLogin.cookie)).data.events;
    assert.ok(activity.some((event: { kind: string }) => event.kind === 'ACCOUNT_CREATED'));
    assert.ok(activity.some((event: { kind: string }) => event.kind === 'ACCOUNT_APPROVED'));
    assert.ok(activity.some((event: { kind: string; dateOnly?: boolean }) => event.kind === 'ACTIVE_DAY' && event.dateOnly === true));
    assert.ok(!activity.some((event: { kind: string }) => event.kind === 'USER_VIEWED'));
    const product = await prisma.product.create({ data: { productName: 'Fixture Speaker ' + randomUUID(), brandName: 'Audio Fixture' } });
    catalogProducts.push(product.id);
    const otherProduct = await prisma.product.create({ data: { productName: 'Fixture Speaker ' + randomUUID(), brandName: 'Audio Fixture' } });
    catalogProducts.push(otherProduct.id);
    await prisma.retailerInventory.create({ data: { retailerId: customer.id, productId: product.id, costPrice: 123, sellingPrice: 150 } });
    await prisma.retailerInventory.create({ data: { retailerId: admin.id, productId: otherProduct.id } });
    const catalogPath = '/admin/users/' + customer.id + '/catalog';
    await call(catalogPath + '?search=audio', 'GET', undefined, login.cookie, 403);
    await call(catalogPath + '?search=' + 'a'.repeat(121), 'GET', undefined, adminLogin.cookie, 400);
    const found = (await call(catalogPath + '?search=audio', 'GET', undefined, adminLogin.cookie)).data.products;
    assert.deepEqual(found.map((row: { id: string }) => row.id), [product.id]);
    assert.deepEqual(Object.keys(found[0]).sort(), ['brandName', 'category', 'id', 'productName']);
    assert.equal((await call(catalogPath + '?search=' + encodeURIComponent(product.productName), 'GET', undefined, adminLogin.cookie)).data.products[0].id, product.id);
    assert.equal((await call(catalogPath + '?search=no-matching-fixture', 'GET', undefined, adminLogin.cookie)).data.products.length, 0);
    const followUpPath = '/admin/follow-ups/' + customer.id;
    const followUpInput = { status: 'OPEN', note: 'Call after onboarding', dueDate: '2027-01-15', expectedVersion: null };
    await call(followUpPath, 'PUT', followUpInput, login.cookie, 403);
    await call(followUpPath, 'PUT', { ...followUpInput, dueDate: '2027-02-30' }, adminLogin.cookie, 400);
    const savedFollowUp = await call(followUpPath, 'PUT', followUpInput, adminLogin.cookie);
    assert.equal(savedFollowUp.data.version, 1);
    assert.equal(savedFollowUp.data.note, followUpInput.note);
    await call(followUpPath, 'PUT', followUpInput, adminLogin.cookie, 409);
    const updatedFollowUp = await call(followUpPath, 'PUT', { ...followUpInput, status: 'CONTACTED', expectedVersion: 1 }, adminLogin.cookie);
    assert.equal(updatedFollowUp.data.version, 2);
    await call(followUpPath, 'PUT', { ...followUpInput, expectedVersion: 1 }, adminLogin.cookie, 409);
    assert.equal((await call(followUpPath, 'GET', undefined, adminLogin.cookie)).data.followUp.status, 'CONTACTED');
    assert.ok((await call('/admin/follow-ups', 'GET', undefined, adminLogin.cookie)).data.followUps.some(
      (row: { userId: string }) => row.userId === customer.id));
    await call('/admin/follow-ups?due=overdue', 'GET', undefined, login.cookie, 403);
    await call('/admin/follow-ups?due=invalid', 'GET', undefined, adminLogin.cookie, 400);
    const utcDate = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    let followUpVersion = 2;
    for (const [due, date] of [['overdue', utcDate(-1)], ['today', utcDate(0)], ['upcoming', utcDate(1)], ['unscheduled', null]] as const) {
      await call(followUpPath, 'PUT', { ...followUpInput, status: 'CONTACTED', dueDate: date, expectedVersion: followUpVersion++ }, adminLogin.cookie);
      const queue: { followUps: { userId: string }[]; counts: Record<string, number> } =
        (await call('/admin/follow-ups?due=' + due, 'GET', undefined, adminLogin.cookie)).data;
      assert.deepEqual(queue.followUps.map((row: { userId: string }) => row.userId), [customer.id]);
      assert.equal(queue.counts[due], 1);
    }
    await call(followUpPath, 'PUT', { ...followUpInput, status: 'DONE', dueDate: utcDate(-1), expectedVersion: followUpVersion }, adminLogin.cookie);
    const doneQueue = (await call('/admin/follow-ups?due=overdue', 'GET', undefined, adminLogin.cookie)).data;
    assert.equal(doneQueue.counts.overdue, 0);
    assert.equal(doneQueue.followUps.length, 0);
    await call('/admin/offers', 'POST', { userId: customer.id, kind: 'NEXT_BILL', percent: 10 }, adminLogin.cookie, 201);
    const plans = await call('/subscriptions/plans', 'GET', undefined, login.cookie);
    assert.equal(plans.data.offer.percent, 10);
    const checkout = await call('/subscriptions/checkout', 'POST',
      { packageCode: 'retailer_full_pos', billingMonths: 1, simulatePayment: true }, login.cookie);
    assert.equal(checkout.data.activated, true);
    assert.equal(Number(checkout.data.subscription.amountPaid), 449.1);
    assert.equal((await call('/subscriptions/plans', 'GET', undefined, login.cookie)).data.offer, null);
    await call('/admin/website/banner', 'PUT', { enabled: true, title: 'Notice', body: 'Maintenance' }, adminLogin.cookie);
    assert.equal((await call('/site/content')).data.banner.title, 'Notice');
    const report = await call('/admin/reports', 'GET', undefined, adminLogin.cookie);
    assert.equal(report.data.periods.length, 3);
    assert.ok(report.data.users >= 2);
    const planStatus = await call('/admin/subscription-status', 'GET', undefined, adminLogin.cookie);
    assert.ok(planStatus.data.subscriptions.some((row: { user: { id: string } }) => row.user.id === customer.id));
    const boundary = subscriptionMonthRange(new Date('2026-12-31T18:30:00.000Z'));
    assert.equal(boundary.start.toISOString(), '2026-12-31T18:30:00.000Z');
    assert.equal(boundary.end.toISOString(), '2027-01-31T18:30:00.000Z');
    const month = subscriptionMonthRange();
    await prisma.subscriptionPaymentRecord.createMany({ data: [
      { userId: customer.id, packageCode: 'retailer_full_pos', billingMonths: 1, amount: '123.45', baseAmount: '123.45',
        paymentReference: randomUUID(), source: 'webhook', createdAt: month.start },
      { userId: customer.id, packageCode: 'retailer_full_pos', billingMonths: 1, amount: '500.00', baseAmount: '500.00',
        paymentReference: randomUUID(), source: 'simulation', createdAt: month.start },
      { userId: customer.id, packageCode: 'retailer_full_pos', billingMonths: 1, amount: '700.00', baseAmount: '700.00',
        paymentReference: randomUUID(), source: 'webhook', createdAt: new Date(month.start.getTime() - 1) },
    ] });
    const revenue = (await call('/admin/subscription-status', 'GET', undefined, adminLogin.cookie)).data;
    assert.equal(Number(revenue.subscriptions.find((row: { user: { id: string } }) => row.user.id === customer.id).receivedThisMonth), 123.45);
    assert.equal(Math.round(Number(revenue.month.received) * 100), Math.round(Number(planStatus.data.month.received) * 100) + 12345);
    await call('/admin/subscription-status', 'GET', undefined, login.cookie, 403);
    await call('/admin/payments?kind=b2b', 'GET', undefined, adminLogin.cookie, 400);
    await call('/admin/payment-notes/b2b/' + randomUUID(), 'GET', undefined, adminLogin.cookie, 400);
    await call('/admin/export?kind=b2b', 'GET', undefined, adminLogin.cookie, 400);
    const feature = await call('/engagement/feedback', 'POST', { kind: 'FEATURE', title: 'Request', body: 'Example' }, login.cookie, 201);
    await call('/engagement/features/' + feature.data.id + '/vote', 'PUT', { voted: true }, adminLogin.cookie);
    const features = await call('/engagement/features', 'GET', undefined, adminLogin.cookie);
    assert.equal(features.data.features[0].voted, true);
    assert.equal(features.data.features[0]._count.votes, 1);
    const statusPath = '/admin/feedback/' + feature.data.id;
    await call(statusPath, 'PATCH', { status: 'IN_PROGRESS' }, login.cookie, 403);
    await Promise.all([call(statusPath, 'PATCH', { status: 'IN_PROGRESS' }, adminLogin.cookie),
      call(statusPath, 'PATCH', { status: 'IN_PROGRESS' }, adminLogin.cookie)]);
    const notices = await prisma.notification.findMany({ where: { userId: customer.id, entityId: feature.data.id } });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].targetUrl, '/help?feedbackId=' + feature.data.id);
    assert.equal((await call('/engagement/features/' + feature.data.id, 'GET', undefined, login.cookie)).data.status, 'IN_PROGRESS');
    assert.equal(await prisma.notification.count({ where: { userId: admin.id, entityId: feature.data.id } }), 0);
    const announcement = { requestId: randomUUID(), title: 'Fixture update', body: 'Private update', recipientIds: [customer.id] };
    announcements.push(announcement.requestId);
    await call('/admin/announcements', 'POST', announcement, login.cookie, 403);
    await call('/admin/announcements', 'POST', { ...announcement, recipientIds: [randomUUID()] }, adminLogin.cookie, 400);
    await Promise.all([call('/admin/announcements', 'POST', announcement, adminLogin.cookie, 201),
      call('/admin/announcements', 'POST', announcement, adminLogin.cookie, 201)]);
    await call('/admin/announcements', 'POST', { ...announcement, body: 'Different' }, adminLogin.cookie, 409);
    assert.equal(await prisma.notification.count({ where: { userId: customer.id, entityId: announcement.requestId } }), 1);
    const receiptsPath = '/admin/announcements/' + announcement.requestId + '/recipients';
    await call(receiptsPath, 'GET', undefined, login.cookie, 403);
    await call('/admin/announcements/' + randomUUID() + '/recipients', 'GET', undefined, adminLogin.cookie, 404);
    const initialReceipts = (await call(receiptsPath, 'GET', undefined, adminLogin.cookie)).data;
    assert.equal(initialReceipts.sent, 1);
    assert.equal(initialReceipts.read, 0);
    assert.equal(initialReceipts.unread, 1);
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: customer.id, entityId: announcement.requestId } });
    await call('/notifications/' + notice.id + '/read', 'PATCH', undefined, login.cookie);
    const readReceipts = (await call(receiptsPath, 'GET', undefined, adminLogin.cookie)).data;
    assert.equal(readReceipts.read, 1);
    assert.equal(readReceipts.unread, 0);
    assert.equal(readReceipts.recipients[0].userId, customer.id);
    assert.ok(readReceipts.recipients[0].readAt);
    assert.equal((await call('/engagement/announcements/' + announcement.requestId, 'GET', undefined, login.cookie)).data.body, announcement.body);
    await call('/engagement/announcements/' + announcement.requestId, 'GET', undefined, adminLogin.cookie, 404);
    assert.ok((await call('/engagement/announcements', 'GET', undefined, login.cookie)).data.announcements.some(
      (row: { id: string }) => row.id === announcement.requestId));
    assert.ok(!(await call('/engagement/announcements', 'GET', undefined, adminLogin.cookie)).data.announcements.some(
      (row: { id: string }) => row.id === announcement.requestId));
    const ticket = await call('/support/my-tickets', 'POST', { name: 'Fixture', email: 'fixture@example.com',
      subject: 'Help', message: 'A question' }, login.cookie, 201);
    const notePath = '/admin/support/tickets/' + ticket.data.id + '/internal-notes';
    const internalNote = { requestId: randomUUID(), body: 'Private investigation note' };
    await call(notePath, 'GET', undefined, login.cookie, 403);
    await call(notePath, 'POST', internalNote, login.cookie, 403);
    await Promise.all([call(notePath, 'POST', internalNote, adminLogin.cookie, 201),
      call(notePath, 'POST', internalNote, adminLogin.cookie, 201)]);
    await call(notePath, 'POST', { ...internalNote, body: 'Changed' }, adminLogin.cookie, 409);
    const internalNotes = (await call(notePath, 'GET', undefined, adminLogin.cookie)).data.notes;
    assert.equal(internalNotes.length, 1);
    assert.equal(internalNotes[0].author.fullName, 'Admin Contract Fixture');
    assert.ok(!JSON.stringify((await call('/support/my-tickets', 'GET', undefined, login.cookie)).data).includes(internalNote.body));
    await prisma.supportTicket.update({ where: { id: ticket.data.id }, data: { createdAt: new Date(Date.now() - 25 * 60 * 60_000) } });
    const waitingPath = '/admin/support/tickets?waiting=over24h';
    const waiting = (await call(waitingPath, 'GET', undefined, adminLogin.cookie)).data;
    assert.ok(waiting.waitingCount >= 1);
    assert.ok(waiting.tickets.some((row: { id: string; waitingOver24Hours: boolean }) => row.id === ticket.data.id && row.waitingOver24Hours));
    await call('/support/my-tickets/' + ticket.data.id + '/reply', 'POST', { requestId: randomUUID(), body: 'New customer message' }, login.cookie, 201);
    assert.ok(!(await call(waitingPath, 'GET', undefined, adminLogin.cookie)).data.tickets.some((row: { id: string }) => row.id === ticket.data.id));
    const template = { requestId: randomUUID(), title: 'Acknowledgement', body: 'We are reviewing your request.' };
    templates.push(template.requestId);
    await call('/admin/support/reply-templates', 'POST', template, login.cookie, 403);
    const createdTemplate = await call('/admin/support/reply-templates', 'POST', template, adminLogin.cookie, 201);
    assert.equal(createdTemplate.data.version, 1);
    await call('/admin/support/reply-templates', 'POST', template, adminLogin.cookie, 201);
    const templatePath = '/admin/support/reply-templates/' + template.requestId;
    const templateUpdate = { title: template.title, body: template.body, isActive: false, expectedVersion: 1 };
    const archived = await call(templatePath, 'PATCH', templateUpdate, adminLogin.cookie);
    assert.equal(archived.data.isActive, false);
    assert.equal(archived.data.version, 2);
    await call(templatePath, 'PATCH', templateUpdate, adminLogin.cookie, 409);
    assert.ok((await call('/admin/support/reply-templates', 'GET', undefined, adminLogin.cookie)).data.some(
      (row: { id: string; isActive: boolean }) => row.id === template.requestId && !row.isActive));
    const triagePath = '/admin/support/tickets/' + ticket.data.id + '/triage';
    const triage = { priority: 'URGENT', assignedAdminId: admin.id, expectedVersion: 0 };
    await call(triagePath, 'PATCH', triage, login.cookie, 403);
    await call(triagePath, 'PATCH', { ...triage, assignedAdminId: customer.id }, adminLogin.cookie, 400);
    const triaged = await call(triagePath, 'PATCH', triage, adminLogin.cookie);
    assert.equal(triaged.data.priority, 'URGENT');
    assert.equal(triaged.data.assignedAdminId, admin.id);
    assert.equal(triaged.data.triageVersion, 1);
    await call(triagePath, 'PATCH', triage, adminLogin.cookie, 409);
    const urgent = await call('/admin/support/tickets?priority=URGENT', 'GET', undefined, adminLogin.cookie);
    assert.ok(urgent.data.tickets.some((row: { id: string }) => row.id === ticket.data.id));
    const assignees = await call('/admin/support/assignees', 'GET', undefined, adminLogin.cookie);
    assert.ok(assignees.data.some((row: { id: string }) => row.id === admin.id));
    await call('/support/my-tickets/' + ticket.data.id + '/reply', 'POST',
      { requestId: randomUUID(), body: 'Other tenant' }, adminLogin.cookie, 404);
    const ratingPath = '/support/my-tickets/' + ticket.data.id + '/satisfaction';
    const rating = { rating: 4, comment: 'Helpful support' };
    await call(ratingPath, 'PUT', rating, login.cookie, 409);
    await call('/admin/support/tickets/' + ticket.data.id, 'PATCH', { status: 'CLOSED' }, adminLogin.cookie);
    await call(ratingPath, 'PUT', rating, adminLogin.cookie, 404);
    await call(ratingPath, 'PUT', { rating: 6 }, login.cookie, 400);
    await Promise.all([call(ratingPath, 'PUT', rating, login.cookie), call(ratingPath, 'PUT', rating, login.cookie)]);
    await call(ratingPath, 'PUT', { rating: 5 }, login.cookie, 409);
    const satisfaction = (await call('/admin/support/satisfaction', 'GET', undefined, adminLogin.cookie)).data;
    assert.equal(satisfaction.count, 1);
    assert.equal(satisfaction.average, 4);
    assert.deepEqual(satisfaction.counts, [0, 0, 0, 1, 0]);
    await call('/admin/support/satisfaction', 'GET', undefined, login.cookie, 403);
    assert.equal((await call('/support/my-tickets', 'GET', undefined, login.cookie)).data[0].satisfaction.rating, 4);
    assert.equal((await call('/support/my-tickets', 'GET', undefined, login.cookie)).data.length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousAdmin === undefined) delete process.env.SHARVIN_ADMIN_USER_IDS;
    else process.env.SHARVIN_ADMIN_USER_IDS = previousAdmin;
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
    await prisma.supportTicket.deleteMany({ where: { userId: { in: users } } });
    await prisma.adminAuditEvent.deleteMany({ where: { actorId: { in: users } } });
    await prisma.adminAnnouncement.deleteMany({ where: { id: { in: announcements } } });
    await prisma.supportReplyTemplate.deleteMany({ where: { id: { in: templates } } });
    await prisma.product.deleteMany({ where: { id: { in: catalogProducts } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  }
});
