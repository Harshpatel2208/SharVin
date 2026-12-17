import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { prisma } from '../db';
import { enqueueAdminSignup, endAdminSession, trackAdminSession } from '../modules/admin/admin-operations';
import { AuthService } from '../modules/auth/auth.service';

test('signup alerts both admins and emails only when neither has a valid session', async () => {
  const db = new URL(process.env.DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(db.hostname) &&
    /^sharvin_test_[a-f0-9]+$/.test(db.searchParams.get('schema') || ''), 'Use an isolated local test schema.');
  const previous = process.env.SHARVIN_ADMIN_USER_IDS;
  const previousEmails = process.env.ADMIN_NOTIFICATION_EMAILS;
  const previousEmail = process.env.ADMIN_NOTIFICATION_EMAIL;
  const ids: string[] = [];
  try {
    const suffix = randomUUID();
    const makeUser = async (name: string, email?: string) => {
      const user = await prisma.user.create({ data: {
        fullName: name, email, userType: 'retailer', isEmailVerified: true, approvalStatus: 'APPROVED',
      } });
      ids.push(user.id);
      return user;
    };
    const a = await makeUser('Admin A', 'a-' + suffix + '@example.invalid');
    const b = await makeUser('Admin B', 'b-' + suffix + '@example.invalid');
    process.env.SHARVIN_ADMIN_USER_IDS = a.id + ',' + b.id;
    delete process.env.ADMIN_NOTIFICATION_EMAILS;
    delete process.env.ADMIN_NOTIFICATION_EMAIL;
    const signup = async (name: string) => {
      const user = await makeUser(name);
      await prisma.$transaction((tx) => enqueueAdminSignup(tx, user));
      return user;
    };
    const first = await signup('First shop');
    assert.equal(await prisma.notification.count({ where: { entityId: first.id, userId: { in: [a.id, b.id] } } }), 2);
    assert.deepEqual(((await prisma.adminMailOutbox.findUniqueOrThrow({ where: { userId: first.id } })).pendingRecipients as string[]).sort(),
      [a.email, b.email].sort());
    const token = AuthService.generateToken({ userId: a.id, tenantId: a.id, userType: 'retailer', principalKind: 'owner' });
    const secondToken = AuthService.generateToken({ userId: a.id, tenantId: a.id, userType: 'retailer', principalKind: 'owner' });
    await trackAdminSession(token);
    await trackAdminSession(secondToken);
    await endAdminSession(token);
    const online = await signup('Second shop');
    assert.equal(await prisma.notification.count({ where: { entityId: online.id, userId: { in: [a.id, b.id] } } }), 2);
    assert.equal(await prisma.adminMailOutbox.findUnique({ where: { userId: online.id } }), null);
    await endAdminSession(secondToken);
    const offline = await signup('Third shop');
    assert.deepEqual(((await prisma.adminMailOutbox.findUniqueOrThrow({ where: { userId: offline.id } })).pendingRecipients as string[]).sort(),
      [a.email, b.email].sort());
  } finally {
    if (previous === undefined) delete process.env.SHARVIN_ADMIN_USER_IDS; else process.env.SHARVIN_ADMIN_USER_IDS = previous;
    if (previousEmails === undefined) delete process.env.ADMIN_NOTIFICATION_EMAILS; else process.env.ADMIN_NOTIFICATION_EMAILS = previousEmails;
    if (previousEmail === undefined) delete process.env.ADMIN_NOTIFICATION_EMAIL; else process.env.ADMIN_NOTIFICATION_EMAIL = previousEmail;
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
