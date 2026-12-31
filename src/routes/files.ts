import { zId } from '@app/contract';
import { attachments, expenses, groups } from '../db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import { ApiError, invalid, notFound } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log } from '../services/activity';
import { imageType } from '../services/storage';
import { params } from './util';

export async function fileRoutes(app: FastifyInstance, { db, bus, storage, config }: Services) {
  async function find(id: string, userId: string, need: 'read' | 'write') {
    const [a] = await db.select().from(attachments).where(and(eq(attachments.id, id), isNull(attachments.deletedAt)));
    if (!a) throw notFound('That photo');
    await groupAccess(db, a.groupId, userId, need).catch((e) => { throw e instanceof ApiError && e.status === 404 ? notFound('That photo') : e; });
    return a;
  }

  app.put('/v1/attachments/:id', { config: { rateLimit: { max: 60 * config.rateLimitScale, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = params(req, 'id');
    // `use=group` makes it the picture of the group. The one before it is no longer used, so `tidy` removes it later.
    const { groupId, expenseId, use } = z.object({ groupId: zId, expenseId: zId.optional(), use: z.literal('group').optional() }).parse(req.query);
    if (use && expenseId) throw invalid('A photo belongs to an expense or to the group, not both.');
    await groupAccess(db, groupId, req.actor.id, 'write');
    const file = await req.file();
    if (!file) throw invalid('Choose a photo to upload.');
    const data = await file.toBuffer();
    const mime = imageType(data);
    if (!mime) throw new ApiError(415, 'bad_type', 'Choose a JPEG, PNG or WebP photo.');
    const [old] = await db.select().from(attachments).where(eq(attachments.id, id));
    if (old) {
      if (old.uploadedBy !== req.actor.id || old.groupId !== groupId) throw new ApiError(409, 'id_taken', 'That ID is already in use.');
      return { id, expenseId: old.expenseId };
    }
    const storageKey = await storage.put(groupId, data, mime);
    try {
      await db.transaction(async (tx) => {
        const { group } = await groupForWrite(tx, groupId, req.actor.id);
        if (use && group.hidden) throw invalid('A balance between two people has no picture.');
        if (expenseId) {
          const [e] = await tx.select().from(expenses).where(and(eq(expenses.id, expenseId), eq(expenses.groupId, groupId)));
          if (!e) throw notFound('That expense');
        }
        await tx.insert(attachments).values({ id, groupId, expenseId: expenseId ?? null, uploadedBy: req.actor.id, storageKey, mime, bytes: data.length });
        if (expenseId) await log(tx, { groupId, actor: req.actor, action: 'created', entityType: 'receipt', entityId: id, after: { expenseId } });
        if (use) {
          await tx.update(groups).set({ photoId: id, updatedAt: new Date() }).where(eq(groups.id, groupId));
          await log(tx, { groupId, actor: req.actor, action: group.photoId ? 'updated' : 'created', entityType: 'photo', entityId: groupId });
        }
      });
    } catch (e) {
      await storage.remove(storageKey).catch(() => {}); // what went wrong first is what matters
      throw e;
    }
    if (expenseId || use) bus.group(groupId);
    return { id, expenseId: expenseId ?? null };
  });

  app.get('/v1/attachments/:id', async (req, reply) => {
    const a = await find(params(req, 'id').id, req.actor.id, 'read');
    const { size } = z.object({ size: z.enum(['small', 'large']).default('large') }).parse(req.query);
    const photo = await storage.get(a.storageKey, size);
    if (!photo) throw notFound('That photo');
    return reply.header('content-type', photo.mime?.startsWith('image/') ? photo.mime : a.mime).header('cache-control', 'private, max-age=3600').header('content-disposition', 'inline').send(photo.data);
  });

  app.delete('/v1/attachments/:id', async (req) => {
    const a = await find(params(req, 'id').id, req.actor.id, 'write');
    await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, a.groupId, req.actor.id);
      await tx.update(attachments).set({ deletedAt: new Date() }).where(eq(attachments.id, a.id));
      if (group.photoId === a.id) {
        await tx.update(groups).set({ photoId: null, updatedAt: new Date() }).where(eq(groups.id, a.groupId));
        await log(tx, { groupId: a.groupId, actor: req.actor, action: 'deleted', entityType: 'photo', entityId: a.groupId });
      } else await log(tx, { groupId: a.groupId, actor: req.actor, action: 'deleted', entityType: 'receipt', entityId: a.id, before: { expenseId: a.expenseId } });
    });
    bus.group(a.groupId);
    return { ok: true };
  });
}
