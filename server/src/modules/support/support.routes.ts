import { Router, NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { prisma } from '../../db';
import { authenticate, authorizeOwner } from '../../middleware/auth.middleware';
import { authorizeSupportAdmin, configuredSupportAdminIds, isPlatformAdmin, isSupportAdmin } from '../../middleware/platform-admin.middleware';
import { EmailService, SupportEmailRejectedError } from '../../services/email.service';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { randomUUID } from 'crypto';
import { audit } from '../admin/admin-operations';
import { registerSupportReplyTemplates } from './support-reply-templates';
import { registerSupportInternalNotes } from './support-internal-notes';

export const supportRouter = Router();
export const adminSupportRouter = Router();

const ticketInput = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  subject: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/),
  message: z.string().trim().min(1).max(5000),
  page: z.string().max(300).regex(/^\/(?!\/)[^?#]*$/).optional(),
  appVersion: z.string().trim().max(80).optional(),
  screenshot: z.string().max(700_000).refine((value) => {
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match) return false;
    const bytes = Buffer.from(match[2], 'base64');
    return match[1] === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }, 'Only PNG and JPEG screenshots are supported').optional(),
});
const ticketId = z.string().uuid();
const replyInput = z.object({ requestId: z.string().uuid(), body: z.string().trim().min(1).max(5000) });
const listInput = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  status: z.enum(['OPEN', 'REPLIED', 'CLOSED']).optional(),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
  waiting: z.enum(['over24h']).optional(),
});
const assigneeFields = { id: true, fullName: true, businessName: true } as const;
const eligibleAssignee = () => ({ id: { in: configuredSupportAdminIds() }, isActive: true, isEmailVerified: true,
  approvalStatus: 'APPROVED', userType: { not: 'driver' as const } });
const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many messages. Please try again later.' } },
});

// Global support access is explicitly granted to owner IDs by the operator.
// A missing configuration denies access to every account, including tenant owners.
supportRouter.get('/admin-access', authenticate, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const user = (req as AuthenticatedRequest).user;
  res.json({ success: true, data: { allowed: isSupportAdmin(user), workspaceAllowed: isPlatformAdmin(user) } });
});

supportRouter.post('/tickets', contactLimiter, async (req, res, next) => {
  try {
    const input = ticketInput.parse(req.body);
    const ticket = await prisma.supportTicket.create({ data: input, select: { id: true } });
    res.status(201).json({ success: true, data: ticket });
  } catch (error) { next(error); }
});

supportRouter.post('/my-tickets', authenticate, contactLimiter, async (req, res, next) => {
  try {
    const input = ticketInput.parse(req.body);
    const userId = (req as AuthenticatedRequest).user!.tenantId;
    const ticket = await prisma.supportTicket.create({ data: { ...input, userId }, select: { id: true } });
    res.status(201).json({ success: true, data: ticket });
  } catch (error) { next(error); }
});
supportRouter.get('/my-tickets', authenticate, async (req, res, next) => {
  try {
    const userId = (req as AuthenticatedRequest).user!.tenantId;
    const tickets = await prisma.supportTicket.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100,
      select: { id: true, subject: true, message: true, status: true, createdAt: true, satisfaction: true,
        replies: { where: { deliveryStatus: 'SENT' }, orderBy: { createdAt: 'asc' }, select: { id: true, body: true, direction: true, createdAt: true } } } });
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: tickets });
  } catch (error) { next(error); }
});
supportRouter.put('/my-tickets/:id/satisfaction', authenticate, async (req, res, next) => {
  try {
    const id = ticketId.parse(req.params.id);
    const { rating, comment } = z.object({ rating: z.number().int().min(1).max(5),
      comment: z.string().trim().max(1000).optional() }).parse(req.body);
    const userId = (req as AuthenticatedRequest).user!.tenantId;
    const result = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ ticket_id: string }[]>`
        SELECT ticket_id FROM support_tickets WHERE ticket_id = ${id} AND user_id = ${userId} FOR UPDATE`;
      if (!locked.length) throw new AppError(AppErrorCode.NOT_FOUND, 'Support ticket not found', 404);
      const ticket = await tx.supportTicket.findUniqueOrThrow({ where: { id }, select: { status: true } });
      if (ticket.status !== 'CLOSED') throw new AppError(AppErrorCode.CONFLICT, 'Only closed tickets can be rated', 409);
      const previous = await tx.supportSatisfaction.findUnique({ where: { ticketId: id } });
      const normalized = comment || null;
      if (previous) {
        if (previous.rating !== rating || previous.comment !== normalized) throw new AppError(AppErrorCode.CONFLICT, 'This ticket has already been rated', 409);
        return previous;
      }
      return tx.supportSatisfaction.create({ data: { ticketId: id, rating, comment: normalized } });
    });
    res.json({ success: true, data: result });
  } catch (error) { next(error); }
});
supportRouter.post('/my-tickets/:id/reply', authenticate, contactLimiter, async (req, res, next) => {
  try {
    const id = ticketId.parse(req.params.id);
    const { requestId, body } = replyInput.parse(req.body);
    const userId = (req as AuthenticatedRequest).user!.tenantId;
    const result = await prisma.$transaction(async (tx) => {
      const ticket = await tx.supportTicket.findFirst({ where: { id, userId }, select: { id: true } });
      if (!ticket) throw new AppError(AppErrorCode.NOT_FOUND, 'Support ticket not found', 404);
      const previous = await tx.supportReply.findUnique({ where: { clientRequestId: requestId } });
      if (previous) {
        if (previous.ticketId !== id || previous.direction !== 'USER' || previous.adminUserId !== userId || previous.body !== body)
          throw new AppError(AppErrorCode.CONFLICT, 'Reply request ID already used', 409);
        return previous;
      }
      const reply = await tx.supportReply.create({ data: { ticketId: id, clientRequestId: requestId, adminUserId: userId,
        body, direction: 'USER', deliveryStatus: 'SENT', sentAt: new Date() } });
      await tx.supportTicket.update({ where: { id }, data: { status: 'OPEN' } });
      return reply;
    });
    res.status(201).json({ success: true, data: result });
  } catch (error) { next(error); }
});

adminSupportRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
adminSupportRouter.use(authenticate, authorizeOwner, authorizeSupportAdmin);
registerSupportReplyTemplates(adminSupportRouter);
registerSupportInternalNotes(adminSupportRouter);
adminSupportRouter.get('/satisfaction', async (_req, res, next) => {
  try {
    const [summary, ...counts] = await Promise.all([
      prisma.supportSatisfaction.aggregate({ _count: { _all: true }, _avg: { rating: true } }),
      ...[1, 2, 3, 4, 5].map((rating) => prisma.supportSatisfaction.count({ where: { rating } })),
    ]);
    res.json({ success: true, data: { count: summary._count._all, average: summary._avg.rating, counts } });
  } catch (error) { next(error); }
});
adminSupportRouter.get('/assignees', async (_req, res, next) => {
  try {
    const admins = await prisma.user.findMany({ where: eligibleAssignee(), select: assigneeFields, orderBy: [{ fullName: 'asc' }, { id: 'asc' }] });
    res.json({ success: true, data: admins });
  } catch (error) { next(error); }
});
adminSupportRouter.get('/tickets', async (req, res, next) => {
  try {
    const { page, status, priority, waiting } = listInput.parse(req.query);
    const cutoff = new Date(Date.now() - 24 * 60 * 60_000);
    const waitingWhere = { status: 'OPEN', createdAt: { lte: cutoff }, replies: { none: { direction: 'USER', createdAt: { gt: cutoff } } } };
    const where = { ...(status && { status }), ...(priority && { priority }), ...(waiting && { AND: waitingWhere }) };
    const [tickets, total, waitingCount] = await Promise.all([
      prisma.supportTicket.findMany({ where, orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * 50, take: 50,
        select: { id: true, name: true, email: true, subject: true, status: true, priority: true, createdAt: true,
          assignedAdmin: { select: assigneeFields }, replies: { where: { direction: 'USER' }, orderBy: { createdAt: 'desc' },
            take: 1, select: { createdAt: true } } } }),
      prisma.supportTicket.count({ where }),
      prisma.supportTicket.count({ where: waitingWhere }),
    ]);
    res.json({ success: true, data: { tickets: tickets.map(({ replies, ...ticket }) => {
      const waitingSince = ticket.status === 'OPEN' ? new Date(Math.max(ticket.createdAt.getTime(), replies[0]?.createdAt.getTime() ?? 0)) : null;
      return { ...ticket, waitingSince, waitingOver24Hours: !!waitingSince && waitingSince <= cutoff };
    }), total, page, waitingCount } });
  } catch (error) { next(error); }
});

adminSupportRouter.get('/tickets/:id', async (req, res, next) => {
  try {
    const id = ticketId.parse(req.params.id);
    const ticket = await prisma.supportTicket.findUnique({ where: { id }, include: {
      assignedAdmin: { select: assigneeFields }, satisfaction: true, replies: { orderBy: { createdAt: 'asc' } } } });
    if (!ticket) throw new AppError(AppErrorCode.NOT_FOUND, 'Support ticket not found', 404);
    res.json({ success: true, data: ticket });
  } catch (error) { next(error); }
});

adminSupportRouter.patch('/tickets/:id/triage', async (req, res, next) => {
  try {
    const id = ticketId.parse(req.params.id);
    const input = z.object({ priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']), assignedAdminId: z.string().uuid().nullable(),
      expectedVersion: z.number().int().min(0) }).parse(req.body);
    const actorId = (req as AuthenticatedRequest).user!.userId;
    const ticket = await prisma.$transaction(async (tx) => {
      if (input.assignedAdminId && !await tx.user.findFirst({ where: { ...eligibleAssignee(), AND: { id: input.assignedAdminId } }, select: { id: true } })) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'Assignee must be an active support administrator', 400);
      }
      const changed = await tx.supportTicket.updateMany({ where: { id, triageVersion: input.expectedVersion }, data: {
        priority: input.priority, assignedAdminId: input.assignedAdminId, triageVersion: { increment: 1 },
      } });
      if (!changed.count) {
        if (!await tx.supportTicket.findUnique({ where: { id }, select: { id: true } })) throw new AppError(AppErrorCode.NOT_FOUND, 'Support ticket not found', 404);
        throw new AppError(AppErrorCode.CONFLICT, 'Ticket assignment changed. Reload and try again.', 409);
      }
      await audit(tx, actorId, 'SUPPORT_TRIAGE_UPDATED', id, { priority: input.priority, assignedAdminId: input.assignedAdminId });
      return tx.supportTicket.findUniqueOrThrow({ where: { id }, include: { assignedAdmin: { select: assigneeFields } } });
    });
    res.json({ success: true, data: ticket });
  } catch (error) { next(error); }
});

adminSupportRouter.patch('/tickets/:id', async (req, res, next) => {
  try {
    const id = ticketId.parse(req.params.id);
    const { status } = z.object({ status: z.enum(['OPEN', 'CLOSED']) }).parse(req.body);
    const ticket = await prisma.supportTicket.update({ where: { id }, data: { status } });
    res.json({ success: true, data: ticket });
  } catch (error) { next(error); }
});

adminSupportRouter.post('/tickets/:id/reply', async (req, res, next) => {
  try {
    const id = ticketId.parse(req.params.id);
    const { requestId, body } = replyInput.parse(req.body);
    const adminId = (req as AuthenticatedRequest).user!.userId;
    const ticket = await prisma.supportTicket.findUnique({ where: { id } });
    if (!ticket) throw new AppError(AppErrorCode.NOT_FOUND, 'Support ticket not found', 404);
    const existing = await prisma.supportReply.findUnique({ where: { clientRequestId: requestId } });
    if (existing) {
      if (existing.ticketId !== id || existing.adminUserId !== adminId || existing.body !== body) {
        throw new AppError(AppErrorCode.CONFLICT, 'Reply request ID already used', 409);
      }
      res.json({ success: true, data: existing });
      return;
    }
    try { EmailService.assertConfigured(); } catch {
      throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Support email is not configured', 503);
    }
    // The unique request ID prevents a repeated HTTP request from sending twice.
    const reply = await prisma.supportReply.create({ data: {
      ticketId: id, clientRequestId: requestId, adminUserId: adminId, body, deliveryStatus: 'SENDING',
    } });
    let deliveryStatus = 'SENT';
    try {
      await EmailService.sendSupportReply(ticket.email, ticket.name, `Re: ${ticket.subject}`, body);
    } catch (error) {
      deliveryStatus = error instanceof SupportEmailRejectedError ? 'FAILED' : 'UNKNOWN';
    }
    const saved = await prisma.$transaction(async (tx) => {
      const result = await tx.supportReply.update({ where: { id: reply.id }, data: {
        deliveryStatus, sentAt: deliveryStatus === 'SENT' ? new Date() : null,
      } });
      if (deliveryStatus === 'SENT') await tx.supportTicket.update({ where: { id }, data: { status: 'REPLIED' } });
      return result;
    });
    res.json({ success: true, data: saved });
  } catch (error) { next(error); }
});
