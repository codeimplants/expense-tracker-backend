import { PUSH_LANGUAGES } from '../shared/contract/push-words';
import { categoryPhrase, zId, zSaveProfile, type Profile } from '@app/contract';
import { and, count, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import type { Reader } from '../db';
import { activityLog, categoryMemory, expenses, members, notifications, users } from '../db/schema';
import { notFound } from '../errors';
import { groupAccess } from '../permissions';
import { log } from '../services/activity';
import { cursor, zLimit, zTimeCursor } from './util';

export async function profileFor(db: Reader, userId: string): Promise<Profile> {
  const [row] = await db.select({
    u: users, memory: sql<Record<string, string>>`(select coalesce(json_object_agg(m.phrase, m.category_id), '{}'::json) from category_memory m where m.user_id = users.id)`,
  }).from(users).where(eq(users.id, userId));
  if (!row) throw notFound('Your account');
  const { u, memory } = row;
  return {
    userId: u.id, name: u.name, email: u.email, phone: u.phone, hasPassword: u.passwordHash !== null, hasGoogle: u.googleId !== null, createdAt: u.createdAt.toISOString(),
    defaultCurrency: u.defaultCurrency, locale: u.locale, timezone: u.timezone, upiId: u.upiId, categoryMemory: memory,
  };
}

export async function accountRoutes(app: FastifyInstance, { db, bus, auth, push }: Services) {
  app.get('/v1/me', (req) => profileFor(db, req.actor.id));

  app.put('/v1/me', async (req) => {
    const body = zSaveProfile.parse(req.body);
    const { actor } = req;
    const touched = await db.transaction(async (tx) => {
      const [old] = await tx.select({ name: users.name }).from(users).where(eq(users.id, actor.id)).for('update');
      await tx.update(users).set({ ...body, updatedAt: new Date() }).where(eq(users.id, actor.id));
      if (!old || body.name === old.name) return [];
      const mine = await tx.update(members).set({ name: body.name, updatedAt: new Date(), version: sql`${members.version} + 1` })
        .where(and(eq(members.userId, actor.id), eq(members.active, true))).returning({ id: members.id, groupId: members.groupId });
      await log(tx, ...mine.map((m) => ({ groupId: m.groupId, actor: { id: actor.id, name: body.name }, action: 'updated', entityType: 'member', entityId: m.id, before: { name: old.name }, after: { name: body.name } })));
      return mine.map((m) => m.groupId);
    });
    auth.forget(actor.id);
    bus.account(actor.id);
    touched.forEach((id) => bus.group(id));
    return profileFor(db, actor.id);
  });

  app.put('/v1/me/category-memory', async (req) => {
    const body = z.object({ description: z.string().max(200), categoryId: zId }).parse(req.body);
    const phrase = categoryPhrase(body.description);
    if (phrase) {
      await db.insert(categoryMemory).values({ userId: req.actor.id, phrase, categoryId: body.categoryId })
        .onConflictDoUpdate({ target: [categoryMemory.userId, categoryMemory.phrase], set: { categoryId: body.categoryId } });
    }
    return { ok: true };
  });

  app.post('/v1/live-ticket', async (req) => ({ ticket: await auth.pass('live', { sub: req.actor.id }) }));

  /** Newest first. Each group is read through its own index and only as far as one page, however long its history is. */
  app.get('/v1/activity', async (req) => {
    const q = z.object({ groupId: zId.optional(), entityId: zId.optional(), before: zTimeCursor.optional(), limit: zLimit.default(50) }).parse(req.query);
    if (q.groupId) await groupAccess(db, q.groupId, req.actor.id, 'read');
    const older = q.before ? sql`and (a.created_at, a.id) < (${q.before[0]}::timestamptz, ${q.before[1]}::uuid)` : sql``;
    const { rows } = await db.execute<{ id: string; group_name: string; group_hidden: boolean }>(sql`
      select x.id, g.name as group_name, g.hidden as group_hidden from members me join groups g on g.id = me.group_id and g.deleted_at is null
      cross join lateral (select a.id, a.created_at from activity_log a where a.group_id = g.id ${q.entityId ? sql`and a.entity_id = ${q.entityId}` : sql``} ${older} order by a.created_at desc, a.id desc limit ${q.limit + 1}) x
      where me.user_id = ${req.actor.id} and me.active ${q.groupId ? sql`and g.id = ${q.groupId}` : sql``} order by x.created_at desc, x.id desc limit ${q.limit + 1}`);
    const page = rows.slice(0, q.limit);
    const names = new Map(page.map((r) => [r.id, r]));
    const list = page.length ? await db.select().from(activityLog).where(inArray(activityLog.id, page.map((r) => r.id))).orderBy(desc(activityLog.createdAt), desc(activityLog.id)) : [];
    const deletedIds = list.filter((a) => a.entityType === 'expense' && a.action === 'deleted').map((a) => a.entityId);
    const gone = deletedIds.length ? await db.select({ id: expenses.id }).from(expenses).where(and(inArray(expenses.id, deletedIds), isNotNull(expenses.deletedAt))) : [];
    const restorable = new Set(gone.map((g) => g.id));
    const last = list.at(-1);
    return {
      activity: list.map((a) => ({ ...a, groupName: names.get(a.id)!.group_name, groupHidden: names.get(a.id)!.group_hidden, canRestore: a.action === 'deleted' && restorable.delete(a.entityId) })),
      next: rows.length > q.limit && last ? cursor(last.createdAt, last.id) : null,
    };
  });

  app.get('/v1/notifications', async (req) => {
    const q = z.object({ before: zTimeCursor.optional(), limit: zLimit.default(50) }).parse(req.query);
    const mine = eq(notifications.userId, req.actor.id);
    const [list, [unread]] = await Promise.all([
      db.select().from(notifications).where(and(mine, q.before ? sql`(${notifications.createdAt}, ${notifications.id}) < (${q.before[0]}::timestamptz, ${q.before[1]}::uuid)` : undefined))
        .orderBy(desc(notifications.createdAt), desc(notifications.id)).limit(q.limit + 1),
      db.select({ n: count() }).from(notifications).where(and(mine, isNull(notifications.readAt))),
    ]);
    const page = list.slice(0, q.limit).map(({ userId: _u, pushedAt: _p, ...n }) => n);
    const last = page.at(-1);
    return { notifications: page, unread: unread!.n, next: list.length > q.limit && last ? cursor(last.createdAt, last.id) : null };
  });
  app.put('/v1/me/push', async (req) => {
    const body = z.object({ token: z.string().min(20).max(4096), language: z.enum(PUSH_LANGUAGES).default('en') }).parse(req.body);
    await push.register({ userId: req.actor.id, sessionId: req.actor.sessionId, ...body });
    return { ok: true };
  });
  app.delete('/v1/me/push', async (req) => {
    await push.unregister(req.actor.sessionId);
    return { ok: true };
  });
  app.post('/v1/notifications/read', async (req) => {
    const { id } = z.object({ id: zId.nullable() }).parse(req.body);
    await db.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.userId, req.actor.id), isNull(notifications.readAt), id ? eq(notifications.id, id) : undefined));
    return { ok: true };
  });
}
