import { zId } from '@app/contract';
import { count, desc, gt, ilike, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Services } from '../context';
import { deletedUsers, expenses, groups, sessions, users } from '../db/schema';
import { ApiError } from '../errors';
import { deleteAccount } from '../services/account';

/**
 * What Nexus reads about this app: its users, the ones who deleted their accounts, and a few totals. Nexus sends a
 * service token. Without one in the settings these routes do not exist. Set it up with scripts/connect-nexus.sh.
 */
export async function adminRoutes(app: FastifyInstance, { db, bus, auth, config }: Services) {
  if (!config.adminToken) return;
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const want = digest(`Bearer ${config.adminToken}`);
  app.addHook('onRequest', async (req) => {
    if (!timingSafeEqual(want, digest(req.headers.authorization ?? ''))) throw new ApiError(401, 'bad_token', 'A service token is needed.');
  });

  /** Nexus asks for everyone in one call. Pages are there for anything else that needs them. */
  app.get('/admin/v1/users', async (req) => {
    const q = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(1000).optional(), search: z.string().trim().max(100).optional() }).parse(req.query);
    const like = q.search ? `%${q.search.replace(/[\\%_]/g, '\\$&')}%` : null;
    const where = like ? or(ilike(users.name, like), ilike(users.phone, like), ilike(users.email, like)) : undefined;
    const [total] = await db.select({ n: count() }).from(users).where(where);
    const query = db.select({ id: users.id, name: users.name, phone: users.phone, email: users.email, createdAt: users.createdAt }).from(users).where(where).orderBy(desc(users.createdAt), desc(users.id)).$dynamic();
    const data = q.limit ? await query.limit(q.limit).offset((q.page - 1) * q.limit) : await query;
    return { data: data.map((u) => ({ ...u, registrationDate: u.createdAt })), total: total!.n, page: q.page, limit: q.limit ?? null };
  });
  app.get('/admin/v1/users/deleted', async () => ({
    data: (await db.select().from(deletedUsers).orderBy(desc(deletedUsers.deletedAt))).map((d) => ({ id: d.userId, originalUserId: d.userId, registeredAt: d.registeredAt, deletedAt: d.deletedAt, deletedBy: d.deletedBy })),
  }));
  /** The same as deleting the account in the app: groups keep their history. 404 means it is already gone. */
  app.delete('/admin/v1/users/:id', async (req) => {
    const id = zId.parse((req.params as { id?: string }).id);
    const touched = await deleteAccount(db, id, 'admin');
    auth.forget(id);
    bus.account(id);
    touched.forEach((g) => bus.group(g));
    return { ok: true };
  });
  app.get('/admin/v1/stats', async () => {
    const week = new Date(Date.now() - 7 * 86400_000);
    const n = (r: { n: number }[]) => r[0]!.n;
    const [people, fresh, active, gone, open, recent] = await Promise.all([
      db.select({ n: count() }).from(users), db.select({ n: count() }).from(users).where(gt(users.createdAt, week)),
      db.select({ n: sql<number>`count(distinct ${sessions.userId})::int` }).from(sessions).where(gt(sessions.lastUsedAt, week)), db.select({ n: count() }).from(deletedUsers),
      db.select({ n: count() }).from(groups).where(sql`deleted_at is null and not hidden`), db.select({ n: count() }).from(expenses).where(gt(expenses.occurredOn, week.toISOString().slice(0, 10))),
    ]);
    return { data: { users: n(people), newUsers7d: n(fresh), activeUsers7d: n(active), deletedUsers: n(gone), groups: n(open), expenses7d: n(recent) } };
  });
}
