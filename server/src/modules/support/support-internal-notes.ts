import { Prisma } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { audit } from '../admin/admin-operations';

const uuid = z.string().uuid();
const includeAuthor = { author: { select: { fullName: true } } } as const;
const missing = () => new AppError(AppErrorCode.NOT_FOUND, 'Support ticket not found', 404);
const conflict = () => new AppError(AppErrorCode.CONFLICT, 'Note request ID already used', 409);

export function registerSupportInternalNotes(router: Router) {
  router.get('/tickets/:id/internal-notes', async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id);
      const page = z.coerce.number().int().min(1).max(100_000).default(1).parse(req.query.page);
      if (!await prisma.supportTicket.findUnique({ where: { id }, select: { id: true } })) throw missing();
      const rows = await prisma.supportInternalNote.findMany({ where: { ticketId: id }, include: includeAuthor,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * 50, take: 51 });
      res.json({ success: true, data: { notes: rows.slice(0, 50), hasMore: rows.length > 50 } });
    } catch (error) { next(error); }
  });

  router.post('/tickets/:id/internal-notes', async (req, res, next) => {
    try {
      const ticketId = uuid.parse(req.params.id);
      const { requestId, body } = z.object({ requestId: uuid, body: z.string().trim().min(1).max(2000) }).parse(req.body);
      const authorId = (req as AuthenticatedRequest).user!.userId;
      const replay = (row: { ticketId: string; authorId: string | null; body: string }) => {
        if (row.ticketId !== ticketId || row.authorId !== authorId || row.body !== body) throw conflict();
      };
      let result;
      try {
        result = await prisma.$transaction(async (tx) => {
          if (!await tx.supportTicket.findUnique({ where: { id: ticketId }, select: { id: true } })) throw missing();
          const existing = await tx.supportInternalNote.findUnique({ where: { id: requestId }, include: includeAuthor });
          if (existing) { replay(existing); return existing; }
          const note = await tx.supportInternalNote.create({ data: { id: requestId, ticketId, authorId, body }, include: includeAuthor });
          await audit(tx, authorId, 'SUPPORT_INTERNAL_NOTE_ADDED', ticketId, { noteId: requestId });
          return note;
        });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
        const existing = await prisma.supportInternalNote.findUnique({ where: { id: requestId }, include: includeAuthor });
        if (!existing) throw error;
        replay(existing); result = existing;
      }
      res.status(201).json({ success: true, data: result });
    } catch (error) { next(error); }
  });
}
