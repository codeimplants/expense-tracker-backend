import { LIMITS, zBulkRate, zComment, zId, zImport, zSaveComment, zSaveExpense, zSearch, EXPENSE_KINDS, type SaveExpense } from '@app/contract';
import { countedExpense, CURRENCIES, expenseNets, explainPair } from '@app/money';
import { and, asc, eq, gte, ilike, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import type { Reader } from '../db';
import { attachments, comments, expenses, members } from '../db/schema';
import { ApiError, idTaken, invalid, notFound, stale } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log, notify } from '../services/activity';
import { addMany, involves, loadExpense, loadExpenses, recount, saveExpense, setDeleted, undoBatch } from '../services/expenses';
import { tellExpense } from '../services/expense-news';
import { groupFor } from '../services/groups';
import { cursor, params, zExpenseCursor, zExplainCursor, zLimit, zVersionQuery } from './util';
import { currentTotal } from '../services/totals';

async function expenseAccess(db: Reader, id: string, userId: string) {
  const [e] = await db.select({ groupId: expenses.groupId }).from(expenses).where(eq(expenses.id, id));
  if (!e) throw notFound('That expense');
  await groupAccess(db, e.groupId, userId, 'read').catch((err) => { throw err instanceof ApiError && err.status === 404 ? notFound('That expense') : err; });
  return e;
}
const olderThan = (c: [string, string, string] | undefined): SQL | undefined =>
  (c ? sql`(${expenses.occurredOn}, ${expenses.createdAt}, ${expenses.id}) < (${c[0]}::date, ${c[1]}::timestamptz, ${c[2]}::uuid)` : undefined);

export async function expenseRoutes(app: FastifyInstance, { db, bus }: Services) {
  /** One page of a group, newest first. */
  async function page(where: SQL | undefined, before: [string, string, string] | undefined, limit: number) {
    const list = await loadExpenses(db, and(isNull(expenses.deletedAt), where, olderThan(before)), { limit: limit + 1 });
    const shown = list.slice(0, limit);
    const last = shown.at(-1);
    return { expenses: shown, next: list.length > limit && last ? cursor(last.occurredOn, last.createdAt, last.id) : null };
  }
  app.get('/v1/groups/:id/expenses', async (req) => {
    const { id } = params(req, 'id');
    const q = z.object({ before: zExpenseCursor.optional(), limit: zLimit.default(LIMITS.page), kind: z.enum(EXPENSE_KINDS).optional(), memberId: zId.optional() }).parse(req.query);
    const { changed } = await groupAccess(db, id, req.actor.id, 'read');
    const found = await page(and(eq(expenses.groupId, id), q.kind ? eq(expenses.kind, q.kind) : undefined, q.memberId ? involves([q.memberId]) : undefined), q.before, q.limit);
    return { ...found, changedAt: changed };
  });
  app.get('/v1/expenses/:id', async (req) => {
    const { id } = params(req, 'id');
    await expenseAccess(db, id, req.actor.id);
    return loadExpense(db, id);
  });
  app.put('/v1/expenses/:id', async (req) => {
    const { id } = params(req, 'id');
    const body = zSaveExpense.parse(req.body);
    if (body.id !== id) throw invalid('The IDs do not match.');
    const { expense, repeated } = await db.transaction(async (tx) => {
      const done = await saveExpense(tx, req.actor, body);
      if (!done.repeated) await tellExpense(tx, req.actor, done.before, done.expense);
      return done;
    });
    if (!repeated) bus.group(expense.groupId);
    return expense;
  });
  app.delete('/v1/expenses/:id', async (req) => {
    const { id } = params(req, 'id');
    const { version } = zVersionQuery.parse(req.query);
    await expenseAccess(db, id, req.actor.id);
    const e = await db.transaction((tx) => setDeleted(tx, req.actor, id, true, version, (before, after) => tellExpense(tx, req.actor, before, after)));
    bus.group(e.groupId);
    return e;
  });
  app.post('/v1/expenses/:id/restore', async (req) => {
    const { id } = params(req, 'id');
    await expenseAccess(db, id, req.actor.id);
    const e = await db.transaction((tx) => setDeleted(tx, req.actor, id, false, null, (_before, after) => tellExpense(tx, req.actor, null, after)));
    bus.group(e.groupId);
    return e;
  });

  /** Several payments that succeed or fail together: settling with a friend across groups, or a whole group at once. */
  app.post('/v1/transfers', async (req) => {
    const list = z.array(zSaveExpense).min(1).max(LIMITS.batch).parse(req.body);
    if (list.some((t) => t.kind !== 'transfer')) throw invalid('Only payments can be recorded here.');
    list.sort((a, b) => (a.groupId < b.groupId ? -1 : 1)); // always lock groups in the same order
    const saved = await db.transaction(async (tx) => {
      const out = [];
      for (const t of list) {
        const done = await saveExpense(tx, req.actor, t);
        if (!done.repeated) await tellExpense(tx, req.actor, done.before, done.expense);
        out.push(done.expense);
      }
      return out;
    });
    new Set(saved.map((e) => e.groupId)).forEach((id) => bus.group(id));
    return saved;
  });
  app.delete('/v1/batches/:id', async (req) => {
    const { id } = params(req, 'id');
    const touched = await db.transaction((tx) => undoBatch(tx, req.actor, id));
    touched.forEach((g) => bus.group(g));
    return { ok: true, groupIds: touched };
  });

  // ---- Importing ----
  app.post('/v1/groups/:id/import', { bodyLimit: 4 * 1024 * 1024 }, async (req) => {
    const { id } = params(req, 'id');
    const body = zImport.parse(req.body);
    if (body.expenses.some((e) => !e.importKey)) throw invalid('Every imported row needs a key.');
    const done = await db.transaction((tx) => addMany(tx, req.actor, id, body.batchId, body.expenses as SaveExpense[]));
    if (done.added) bus.group(id);
    return done;
  });

  // ---- Changing many rates at once ----
  app.post('/v1/groups/:id/rates', async (req) => {
    const { id } = params(req, 'id');
    const { version } = zVersionQuery.parse(req.query);
    const body = zBulkRate.parse(req.body);
    const changed = await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, req.actor.id);
      if (version !== null && version !== group.version) throw stale(await groupFor(tx, req.actor.id, id));
      if (body.currency === group.currency) throw invalid('That is the group’s own currency, so it has no rate.', 'bad_rate');
      const n = await recount(tx, req.actor, id, group.currency, (e) => (e.currency === body.currency && !e.deletedAt && (!body.from || e.occurredOn >= body.from) && (!body.to || e.occurredOn <= body.to)
        ? { rate: body.rate, rateDate: body.date, rateSource: body.source } : undefined));
      if (n) await log(tx, { groupId: id, actor: req.actor, action: 'rate_changed', entityType: 'group', entityId: id, after: { currency: body.currency, rate: body.rate, count: n, from: body.from, to: body.to } });
      return n;
    });
    if (changed) bus.group(id);
    return { changed };
  });

  // ---- The sums behind a balance ----
  /**
   * Every expense that moved one person's balance, or what one person owes another, newest first. The running total is
   * already known, so the newest line starts there and each older line takes its effect off. A page costs the same
   * wherever it is in the history.
   */
  app.get('/v1/groups/:id/explain', async (req) => {
    const { id } = params(req, 'id');
    const q = z.object({ memberId: zId, otherId: zId.optional(), currency: z.string().length(3), before: zExplainCursor.optional(), limit: zLimit.default(LIMITS.page) }).parse(req.query);
    const { group } = await groupAccess(db, id, req.actor.id, 'read');
    const { memberId, otherId, currency } = q;
    let place = q.before && ([q.before[0], q.before[1], q.before[2]] as [string, string, string]);
    let running = q.before ? BigInt(q.before[3]) : await currentTotal(db, id, currency, memberId, otherId);
    // One of two people must have paid for an expense to leave one of them owing the other.
    const where = and(eq(expenses.groupId, id), isNull(expenses.deletedAt), eq(expenses.counted, true), eq(expenses.countedCurrency, currency), involves([memberId]),
      otherId ? and(involves([otherId]), sql`exists (select 1 from expense_payers x where x.expense_id = ${expenses.id} and x.member_id in (${memberId}::uuid, ${otherId}::uuid))`) : undefined);
    const lines = [];
    for (;;) {
      const list = await loadExpenses(db, and(where, olderThan(place)), { limit: q.limit + 1 });
      for (const e of list) {
        const c = countedExpense(e, group.currency);
        const effect = otherId ? explainPair([c], memberId, otherId, currency)[0]?.amountMinor ?? 0n : expenseNets(c).get(memberId) ?? 0n;
        const [paid, share] = [c.payers.get(memberId) ?? 0n, c.shares.get(memberId) ?? 0n];
        if (otherId ? effect === 0n : paid === 0n && share === 0n) continue;
        if (lines.length === q.limit) return { lines, next: cursor(...place!, String(running)) };
        lines.push({ expenseId: e.id, description: e.description, kind: e.kind, categoryId: e.categoryId, occurredOn: e.occurredOn, currency: c.currency, amountMinor: c.amountMinor, paidMinor: paid, shareMinor: share, effectMinor: effect, runningMinor: running });
        running -= effect;
        place = [e.occurredOn, e.createdAt, e.id];
      }
      const last = list.at(-1);
      if (list.length <= q.limit || !last) return { lines, next: null };
      place = [last.occurredOn, last.createdAt, last.id];
    }
  });

  // ---- Comments ----
  app.get('/v1/expenses/:id/comments', async (req) => {
    const { id } = params(req, 'id');
    await expenseAccess(db, id, req.actor.id);
    return db.select({ id: comments.id, expenseId: comments.expenseId, userId: comments.userId, authorName: comments.authorName, body: comments.body, createdAt: comments.createdAt })
      .from(comments).where(and(eq(comments.expenseId, id), isNull(comments.deletedAt))).orderBy(asc(comments.createdAt)).limit(500);
  });
  app.put('/v1/comments/:id', async (req) => {
    const { id } = params(req, 'id');
    const body = zSaveComment.parse(req.body);
    const { groupId } = await expenseAccess(db, body.expenseId, req.actor.id);
    const saved = await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, groupId, req.actor.id);
      const [old] = await tx.select().from(comments).where(eq(comments.id, id));
      if (old) {
        if (old.userId !== req.actor.id || old.expenseId !== body.expenseId) throw idTaken();
        return old;
      }
      const [c] = await tx.insert(comments).values({ id, ...body, userId: req.actor.id, authorName: req.actor.name, createdAt: new Date() }).returning();
      const e = await loadExpense(tx, body.expenseId);
      const involved = new Set([...e.payers, ...e.shares].map((l) => l.memberId));
      const earlier = await tx.selectDistinct({ userId: comments.userId }).from(comments).where(eq(comments.expenseId, e.id));
      const people = await tx.select({ id: members.id, userId: members.userId }).from(members).where(and(eq(members.groupId, groupId), eq(members.active, true)));
      const talked = new Set(earlier.map((x) => x.userId));
      const to = people.filter((p) => p.userId && p.userId !== req.actor.id && (involved.has(p.id) || p.userId === e.createdBy || talked.has(p.userId))).map((p) => p.userId!);
      await notify(tx, to, {
        kind: 'comment', title: `${req.actor.name} commented on ${e.description}`, body: group.hidden ? body.body : `${group.name}: ${body.body}`,
        groupId, entityType: 'expense', entityId: e.id,
      });
      await log(tx, { groupId, actor: req.actor, action: 'commented', entityType: 'comment', entityId: id, after: { body: body.body, expenseId: e.id, description: e.description } });
      return c!;
    });
    bus.group(groupId);
    return zComment.parse({ ...saved, createdAt: saved.createdAt.toISOString() });
  });
  app.delete('/v1/comments/:id', async (req) => {
    const { id } = params(req, 'id');
    const [c] = await db.select({ c: comments, groupId: expenses.groupId }).from(comments).innerJoin(expenses, eq(expenses.id, comments.expenseId)).where(eq(comments.id, id));
    if (!c || c.c.userId !== req.actor.id) throw notFound('That comment');
    await db.transaction(async (tx) => {
      await groupForWrite(tx, c.groupId, req.actor.id);
      if (c.c.deletedAt) return;
      await tx.update(comments).set({ deletedAt: new Date() }).where(eq(comments.id, id));
      await log(tx, { groupId: c.groupId, actor: req.actor, action: 'deleted', entityType: 'comment', entityId: id, before: { body: c.c.body, expenseId: c.c.expenseId } });
    });
    bus.group(c.groupId);
    return { ok: true };
  });

  // ---- Search ----
  app.get('/v1/search', async (req) => {
    const { before, ...f } = zSearch.extend({ before: zExpenseCursor.optional() }).parse(req.query);
    const like = f.q ? `%${f.q.replace(/[\\%_]/g, '\\$&')}%` : null;
    const people = f.memberIds ? z.array(zId).max(200).parse(f.memberIds.split(',')) : null;
    // Amounts are typed in whole units, so scale each row by its own currency's decimals.
    const odd = CURRENCIES.filter((c) => c.decimals !== 2);
    const scale = sql`case ${sql.join(odd.map((c) => sql`when ${expenses.currency} = ${c.code} then ${sql.raw(String(10 ** c.decimals))}`), sql` `)} else 100 end`;
    const where = and(
      sql`${expenses.groupId} in (select me.group_id from members me join groups g on g.id = me.group_id and g.deleted_at is null where me.user_id = ${req.actor.id} and me.active)`,
      like ? sql`(${ilike(expenses.description, like)} or ${ilike(expenses.notes, like)} or exists (select 1 from comments c where c.expense_id = ${expenses.id} and c.deleted_at is null and c.body ilike ${like}))` : undefined,
      f.groupId ? eq(expenses.groupId, f.groupId) : undefined,
      people ? involves(people) : undefined,
      f.categoryId ? eq(expenses.categoryId, zId.parse(f.categoryId)) : undefined,
      f.kind ? eq(expenses.kind, f.kind) : undefined,
      f.currency ? eq(expenses.currency, f.currency) : undefined,
      f.from ? gte(expenses.occurredOn, f.from) : undefined,
      f.to ? lte(expenses.occurredOn, f.to) : undefined,
      f.min ? sql`${expenses.amountMinor} >= ${f.min}::numeric * ${scale}` : undefined,
      f.max ? sql`${expenses.amountMinor} <= ${f.max}::numeric * ${scale}` : undefined,
    );
    const [found, totals] = await Promise.all([
      page(where, before, LIMITS.page),
      before ? [] : db.select({
        currency: expenses.countedCurrency, count: sql<number>`count(*)::int`,
        amountMinor: sql<string>`coalesce(sum(case ${expenses.kind} when 'expense' then ${expenses.countedMinor} when 'income' then -${expenses.countedMinor} else 0 end), 0)::text`,
      }).from(expenses).where(and(isNull(expenses.deletedAt), where)).groupBy(expenses.countedCurrency).orderBy(sql`count(*) desc`),
    ]);
    return { ...found, totals };
  });

  /** Joins photos uploaded before the expense was saved. */
  app.post('/v1/expenses/:id/attachments', async (req) => {
    const { id } = params(req, 'id');
    const { attachmentIds } = z.object({ attachmentIds: z.array(zId).min(1).max(20) }).parse(req.body);
    const { groupId } = await expenseAccess(db, id, req.actor.id);
    await db.transaction(async (tx) => {
      await groupForWrite(tx, groupId, req.actor.id);
      const linked = await tx.update(attachments).set({ expenseId: id })
        .where(and(inArray(attachments.id, attachmentIds), eq(attachments.groupId, groupId), isNull(attachments.expenseId))).returning();
      await log(tx, ...linked.map((a) => ({ groupId, actor: req.actor, action: 'created', entityType: 'receipt', entityId: a.id, after: { expenseId: id } })));
    });
    bus.group(groupId);
    return loadExpense(db, id);
  });
}
