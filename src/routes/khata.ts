import { addDays, LIMITS, monthLater, todayIn, zSaveKhata, zSaveKhataEntry } from '@app/contract';
import { and, desc, eq, getTableColumns, gt, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../context';
import type { Db, Tx } from '../db';
import { khataEntries, khatas, users } from '../db/schema';
import { idTaken, invalid, notFound, stale } from '../errors';
import { addKhataDues } from '../services/khata';
import { params, zVersionQuery } from './util';

type Row = typeof khatas.$inferSelect;
type EntryRow = typeof khataEntries.$inferSelect;
const entryView = ({ autoOn, updatedAt: _u, deletedAt: _d, ...e }: EntryRow) => ({ ...e, auto: autoOn !== null });
const timezoneOf = async (db: Db | Tx, userId: string) => (await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, userId)))[0]?.timezone ?? 'UTC';

/** Somebody's own khatas with their totals. The totals are added up here in one go, however many entries there are. */
async function list(db: Db, userId: string, only?: string) {
  const month = todayIn(await timezoneOf(db, userId)).slice(0, 7);
  const e = khataEntries;
  const [from, until] = [`${month}-01`, monthLater(`${month}-01`, 1)];
  const sums = db.select({
    khataId: e.khataId,
    balance: sql<string>`coalesce(sum(case when ${e.kind} = 'paid' then -${e.amountMinor} else ${e.amountMinor} end) filter (where ${e.counted}), 0)`.as('balance'),
    month: sql<string>`coalesce(sum(case ${e.kind} when 'paid' then ${e.amountMinor} else -${e.amountMinor} end) filter (where ${e.kind} <> 'due' and ${e.occurredOn} >= ${from}::date and ${e.occurredOn} < ${until}::date), 0)`.as('month'),
  }).from(e).innerJoin(khatas, eq(khatas.id, e.khataId)).where(and(eq(khatas.userId, userId), isNull(e.deletedAt))).groupBy(e.khataId).as('sums');
  const rows = await db.select({ ...getTableColumns(khatas), balance: sums.balance, month: sums.month }).from(khatas).leftJoin(sums, eq(sums.khataId, khatas.id))
    .where(and(eq(khatas.userId, userId), isNull(khatas.deletedAt), only ? eq(khatas.id, only) : undefined)).orderBy(khatas.createdAt).limit(500);
  return rows.map(({ userId: _u, dueDay: _d, createdAt: _c, deletedAt: _x, balance, month: paid, ...k }) => ({ ...k, balanceMinor: balance ?? '0', monthMinor: paid ?? '0' }));
}

/** Only its owner ever finds a khata. For everybody else it does not exist. */
export async function khataRoutes(app: FastifyInstance, { db, bus }: Services) {
  const mine = async (tx: Tx, id: string, userId: string): Promise<Row> => {
    const [k] = await tx.select().from(khatas).where(and(eq(khatas.id, id), eq(khatas.userId, userId))).for('update');
    if (!k || k.deletedAt) throw notFound('That khata');
    return k;
  };

  app.get('/v1/khatas', async (req) => list(db, req.actor.id));

  app.put('/v1/khatas/:id', async (req) => {
    const { id } = params(req, 'id');
    const { baseVersion, archived, ...body } = zSaveKhata.parse(req.body);
    const userId = req.actor.id;
    const today = todayIn(await timezoneOf(db, userId));
    if (body.nextDueOn && body.nextDueOn < addDays(today, -5 * 366)) throw invalid('Choose a date in the last 5 years.');
    // A monthly amount only makes sense with a balance.
    const values = { ...body, keepsBalance: body.keepsBalance || body.monthlyMinor !== null };
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(khatas).where(eq(khatas.id, id)).for('update');
      if (row && row.userId !== userId) throw idTaken();
      const dueDay = !body.nextDueOn ? null : row?.nextDueOn === body.nextDueOn ? row.dueDay : Number(body.nextDueOn.slice(8));
      if (baseVersion === null) {
        if (!row) await tx.insert(khatas).values({ id, userId, ...values, dueDay, archivedAt: archived ? new Date() : null });
        return;
      }
      if (!row || row.deletedAt) throw notFound('That khata');
      if (row.version !== baseVersion) throw stale((await list(db, userId, id))[0]);
      // The months it spent in the archive are not asked for afterwards.
      if (row.archivedAt && !archived && values.nextDueOn) while (values.nextDueOn < today) values.nextDueOn = monthLater(values.nextDueOn, dueDay!);
      await tx.update(khatas).set({ ...values, currency: row.currency, dueDay, archivedAt: archived ? row.archivedAt ?? new Date() : null, updatedAt: new Date(), version: row.version + 1 }).where(eq(khatas.id, id));
    });
    await addKhataDues(db, new Date(), id);
    bus.khata(userId);
    const [saved] = await list(db, userId, id);
    if (!saved) throw notFound('That khata');
    return saved;
  });

  app.delete('/v1/khatas/:id', async (req) => {
    const { id } = params(req, 'id');
    const { version } = zVersionQuery.parse(req.query);
    await db.transaction(async (tx) => {
      const k = await mine(tx, id, req.actor.id);
      if (version !== null && k.version !== version) throw stale((await list(db, req.actor.id, id))[0]);
      await tx.update(khatas).set({ deletedAt: new Date(), version: k.version + 1 }).where(eq(khatas.id, id));
    });
    bus.khata(req.actor.id);
    return { ok: true };
  });

  const recent = () => gt(khatas.deletedAt, new Date(Date.now() - LIMITS.khataRestoreDays * 86400_000));
  app.get('/v1/khatas/deleted', (req) => db.select({ id: khatas.id, name: khatas.name, kind: khatas.kind, deletedAt: khatas.deletedAt }).from(khatas).where(and(eq(khatas.userId, req.actor.id), recent())).orderBy(desc(khatas.deletedAt)).limit(50));
  app.post('/v1/khatas/:id/restore', async (req) => {
    const { id } = params(req, 'id');
    const userId = req.actor.id;
    await db.update(khatas).set({ deletedAt: null, updatedAt: new Date(), version: sql`${khatas.version} + 1` }).where(and(eq(khatas.id, id), eq(khatas.userId, userId), recent()));
    // A monthly amount whose day came in the meantime is still due.
    await addKhataDues(db, new Date(), id);
    const [back] = await list(db, userId, id);
    if (!back) throw notFound('That khata');
    bus.khata(userId);
    return back;
  });

  // ---- What was paid and what is due ----
  app.get('/v1/khatas/:id/entries', async (req) => {
    const { id } = params(req, 'id');
    const [k] = await db.select({ id: khatas.id }).from(khatas).where(and(eq(khatas.id, id), eq(khatas.userId, req.actor.id), isNull(khatas.deletedAt)));
    if (!k) throw notFound('That khata');
    return (await db.select().from(khataEntries).where(and(eq(khataEntries.khataId, id), isNull(khataEntries.deletedAt))).orderBy(desc(khataEntries.occurredOn), desc(khataEntries.createdAt)).limit(5000)).map(entryView);
  });

  app.put('/v1/khata-entries/:id', async (req) => {
    const { id } = params(req, 'id');
    const { baseVersion, khataId, ...body } = zSaveKhataEntry.parse(req.body);
    const saved = await db.transaction(async (tx) => {
      const k = await mine(tx, khataId, req.actor.id);
      const [row] = await tx.select().from(khataEntries).where(eq(khataEntries.id, id));
      if (row && row.khataId !== khataId) throw idTaken();
      if (baseVersion === null) return row ?? (await tx.insert(khataEntries).values({ id, khataId, ...body, counted: k.keepsBalance }).returning())[0]!;
      if (!row || row.deletedAt) throw notFound('That entry');
      if (row.version !== baseVersion) throw stale(entryView(row));
      return (await tx.update(khataEntries).set({ ...body, updatedAt: new Date(), version: row.version + 1 }).where(eq(khataEntries.id, id)).returning())[0]!;
    });
    bus.khata(req.actor.id);
    return entryView(saved);
  });

  app.delete('/v1/khata-entries/:id', async (req) => {
    const { id } = params(req, 'id');
    const { version } = zVersionQuery.parse(req.query);
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(khataEntries).where(eq(khataEntries.id, id));
      if (!row) throw notFound('That entry');
      await mine(tx, row.khataId, req.actor.id).catch(() => { throw notFound('That entry'); });
      const [now] = await tx.select().from(khataEntries).where(eq(khataEntries.id, id));
      if (now!.deletedAt) return;
      if (version !== null && now!.version !== version) throw stale(entryView(now!));
      await tx.update(khataEntries).set({ deletedAt: new Date(), version: now!.version + 1 }).where(eq(khataEntries.id, id));
    });
    bus.khata(req.actor.id);
    return { ok: true };
  });
}
