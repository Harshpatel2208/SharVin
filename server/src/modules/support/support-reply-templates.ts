import { Prisma } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { audit } from '../admin/admin-operations';

const content = { title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(5000) };
const conflict = () => new AppError(AppErrorCode.CONFLICT, 'Template changed. Reload and try again.', 409);

export function registerSupportReplyTemplates(router: Router) {
  router.get('/reply-templates', async (_req, res, next) => {
    try {
      const rows = await prisma.supportReplyTemplate.findMany({ orderBy: [{ isActive: 'desc' }, { title: 'asc' }, { id: 'asc' }] });
      res.json({ success: true, data: rows });
    } catch (error) { next(error); }
  });

  router.post('/reply-templates', async (req, res, next) => {
    try {
      const { requestId, title, body } = z.object({ requestId: z.string().uuid(), ...content }).parse(req.body);
      const actor = (req as AuthenticatedRequest).user!.userId;
      const replay = (row: { createdBy: string; title: string; body: string }) => {
        if (row.createdBy !== actor || row.title !== title || row.body !== body) throw conflict();
      };
      let result;
      try {
        result = await prisma.$transaction(async (tx) => {
          const existing = await tx.supportReplyTemplate.findUnique({ where: { id: requestId } });
          if (existing) { replay(existing); return existing; }
          const row = await tx.supportReplyTemplate.create({ data: { id: requestId, title, body, createdBy: actor } });
          await audit(tx, actor, 'SUPPORT_TEMPLATE_CREATED', row.id);
          return row;
        });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
        const existing = await prisma.supportReplyTemplate.findUnique({ where: { id: requestId } });
        if (!existing) throw error;
        replay(existing); result = existing;
      }
      res.status(201).json({ success: true, data: result });
    } catch (error) { next(error); }
  });

  router.patch('/reply-templates/:id', async (req, res, next) => {
    try {
      const id = z.string().uuid().parse(req.params.id);
      const input = z.object({ ...content, isActive: z.boolean(), expectedVersion: z.number().int().positive() }).parse(req.body);
      const actor = (req as AuthenticatedRequest).user!.userId;
      const result = await prisma.$transaction(async (tx) => {
        const changed = await tx.supportReplyTemplate.updateMany({ where: { id, version: input.expectedVersion },
          data: { title: input.title, body: input.body, isActive: input.isActive, version: { increment: 1 } } });
        if (!changed.count) {
          if (!await tx.supportReplyTemplate.findUnique({ where: { id }, select: { id: true } })) throw new AppError(AppErrorCode.NOT_FOUND, 'Template not found', 404);
          throw conflict();
        }
        await audit(tx, actor, 'SUPPORT_TEMPLATE_UPDATED', id, { isActive: input.isActive });
        return tx.supportReplyTemplate.findUniqueOrThrow({ where: { id } });
      });
      res.json({ success: true, data: result });
    } catch (error) { next(error); }
  });
}
