import { checkPeople, fingerprint, isBuiltInCategory, isCounted, verifyMoney, type Expense, type Part, type SaveExpense } from '@app/contract';
import { contributionOf, countedExpense, mergeContributions, type Contribution, type CountedExpense } from '@app/money';
import { and, asc, desc, eq, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { Actor } from '../context';
import { isTaken, jsonList, type Reader, type Tx } from '../db';
import { categories, expenseItemMembers, expenseItems, expensePayers, expenses, expenseShares, members } from '../db/schema';
import { ApiError, idTaken, invalid, notFound, stale } from '../errors';
import { groupForWrite } from '../permissions';
import { log, plain } from './activity';
import { applyDelta, replaceTotals } from './totals';

type Row = typeof expenses.$inferSelect;
const PAYERS = `'memberId', p.member_id, 'amountMinor', p.amount_minor::text`;
const SHARES = `'memberId', s.member_id, 'inputValue', s.input_value::text, 'amountMinor', s.amount_minor::text, 'locked', s.locked`;
const ITEMS = `'id', i.id, 'name', i.name, 'kind', i.kind, 'amountMinor', i.amount_minor::text, 'members',
  (select coalesce(json_agg(json_build_object('memberId', im.member_id, 'weight', im.weight::text) order by im.member_id), '[]'::json) from expense_item_members im where im.item_id = i.id)`;
type Line = { memberId: string; amountMinor: string };

/** Expenses with everything attached to them, in one query. Newest first unless `oldest` is asked for. */
export async function loadExpenses(tx: Reader, where: SQL | undefined, opts: { limit?: number; oldest?: boolean; byId?: boolean } = {}): Promise<Expense[]> {
  const dir = opts.oldest ? asc : desc;
  const query = tx.select({
    e: expenses,
    payers: jsonList<Line>(PAYERS, 'expense_payers p where p.expense_id = expenses.id', 'p.member_id'),
    shares: jsonList<Line & { inputValue: string | null; locked: boolean }>(SHARES, 'expense_shares s where s.expense_id = expenses.id', 's.member_id'),
    items: jsonList<{ id: string; name: string; kind: 'item' | 'tax' | 'tip' | 'discount'; amountMinor: string; members: { memberId: string; weight: string }[] }>(
      ITEMS, `expense_items i where i.expense_id = expenses.id and expenses.split_type = 'itemized'`, 'i.position'),
    commentCount: sql<number>`(select count(*)::int from comments c where c.expense_id = expenses.id and c.deleted_at is null)`,
    attachmentIds: sql<string[]>`(select coalesce(json_agg(a.id order by a.created_at), '[]'::json) from attachments a where a.expense_id = expenses.id and a.deleted_at is null)`,
  }).from(expenses).where(where).orderBy(...(opts.byId ? [asc(expenses.id)] : [dir(expenses.occurredOn), dir(expenses.createdAt), dir(expenses.id)]));
  const rows = opts.limit ? await query.limit(opts.limit) : await query;
  return rows.map(({ e, payers, shares, items, ...rest }) => {
    const { updatedBy: _u, countedCurrency: _c, countedMinor: _m, ...fields } = e;
    return {
      ...fields, ...rest,
      createdAt: e.createdAt.toISOString(), updatedAt: e.updatedAt.toISOString(), deletedAt: e.deletedAt?.toISOString() ?? null,
      parts: (e.parts as { kind: Part['kind']; amountMinor: string; mode: Part['mode'] }[]).map((p) => ({ ...p, amountMinor: BigInt(p.amountMinor) })),
      payers: payers.map((p) => ({ memberId: p.memberId, amountMinor: BigInt(p.amountMinor) })),
      shares: shares.map((s) => ({ ...s, inputValue: s.inputValue === null ? null : BigInt(s.inputValue), amountMinor: BigInt(s.amountMinor) })),
      items: items.map((i) => ({ ...i, amountMinor: BigInt(i.amountMinor), members: i.members.map((m) => ({ memberId: m.memberId, weight: BigInt(m.weight) })) })),
    };
  });
}

export async function loadExpense(tx: Reader, id: string): Promise<Expense> {
  const [e] = await loadExpenses(tx, eq(expenses.id, id));
  if (!e) throw notFound('That expense');
  return e;
}

/** Walks a group's live expenses in pages, oldest first, for exports. */
export async function* everyExpense(tx: Reader, groupId: string, where?: SQL): AsyncGenerator<Expense[]> {
  let after: SQL | undefined;
  for (;;) {
    const page = await loadExpenses(tx, and(eq(expenses.groupId, groupId), isNull(expenses.deletedAt), where, after), { limit: 500, oldest: true });
    if (page.length) yield page;
    if (page.length < 500) return;
    const last = page.at(-1)!;
    after = sql`(${expenses.occurredOn}, ${expenses.createdAt}, ${expenses.id}) > (${last.occurredOn}::date, ${last.createdAt}::timestamptz, ${last.id}::uuid)`;
  }
}

const inputOf = (e: SaveExpense, s: SaveExpense['shares'][number]) => (e.splitType === 'itemized' ? null : e.splitType === 'equal' ? 1n : s.inputValue);

/** Writes who paid, who shares and the items of one or many new expenses, with one statement for each table. */
export async function writeLines(tx: Tx, list: readonly { input: SaveExpense; counted: CountedExpense }[]): Promise<void> {
  await tx.insert(expensePayers).values(list.flatMap(({ input: e, counted }) => e.payers.map((p) => ({ expenseId: e.id, memberId: p.memberId, amountMinor: p.amountMinor, countedMinor: counted.payers.get(p.memberId)! }))));
  await tx.insert(expenseShares).values(list.flatMap(({ input: e, counted }) => e.shares.map((s) => ({
    expenseId: e.id, memberId: s.memberId, amountMinor: s.amountMinor, countedMinor: counted.shares.get(s.memberId)!, inputValue: inputOf(e, s), locked: e.splitType === 'exact' && s.locked,
  }))));
  const items = list.flatMap(({ input: e }) => e.items.map((i, position) => ({ expenseId: e.id, position, ...i })));
  if (!items.length) return;
  await tx.insert(expenseItems).values(items.map(({ members: _m, ...i }) => i)).catch((e: unknown) => { throw isTaken(e) ? idTaken('An item ID') : e; });
  const people = items.flatMap((i) => i.members.map((m) => ({ itemId: i.id, memberId: m.memberId, weight: m.weight })));
  if (people.length) await tx.insert(expenseItemMembers).values(people);
}

async function checkCategories(tx: Tx, groupId: string, ids: readonly (string | null)[]): Promise<void> {
  const own = [...new Set(ids)].filter((id): id is string => id !== null && !isBuiltInCategory(id));
  if (!own.length) return;
  const found = await tx.select({ id: categories.id }).from(categories).where(and(inArray(categories.id, own), eq(categories.groupId, groupId)));
  if (found.length !== own.length) throw invalid('That category is not in this group.');
}

const columns = (e: SaveExpense, counted: CountedExpense, isDue: boolean) => ({
  kind: e.kind, description: e.description, categoryId: e.kind === 'transfer' ? null : e.categoryId, amountMinor: e.amountMinor, currency: e.currency,
  rate: e.rate, rateDate: e.rateDate, rateSource: e.rateSource, splitType: e.splitType, occurredOn: e.occurredOn, notes: e.notes,
  parts: plain(e.parts) ?? [], entryMode: e.entryMode, counted: isDue, countedCurrency: counted.currency, countedMinor: counted.amountMinor,
});

export async function saveExpense(tx: Tx, actor: Actor, input: SaveExpense, opts: { ruleId?: string } = {}): Promise<{ expense: Expense; before: Expense | null; repeated: boolean }> {
  const { group } = await groupForWrite(tx, input.groupId, actor.id);
  const [row] = await tx.select({ groupId: expenses.groupId, version: expenses.version, createdBy: expenses.createdBy, updatedBy: expenses.updatedBy, deletedAt: expenses.deletedAt })
    .from(expenses).where(eq(expenses.id, input.id));
  const before = row && row.groupId === input.groupId ? await loadExpense(tx, input.id) : null;

  if (input.baseVersion === null) {
    if (row && (!before || row.createdBy !== actor.id)) throw idTaken();
    if (before) return { expense: before, before, repeated: true };
  } else {
    if (!row || !before) throw notFound('That expense');
    if (row.version !== input.baseVersion) {
      const sameEditAgain = row.version === input.baseVersion + 1 && row.updatedBy === actor.id && !row.deletedAt && fingerprint(before) === fingerprint(input);
      if (sameEditAgain) return { expense: before, before, repeated: true };
      throw stale(before);
    }
    if (row.deletedAt) throw new ApiError(409, 'deleted', 'This expense was deleted. Restore it before editing.', { current: before });
  }

  const people = new Map((await tx.select({ id: members.id, name: members.name, active: members.active }).from(members).where(eq(members.groupId, input.groupId))).map((m) => [m.id, m]));
  checkPeople(input, people, before);
  await checkCategories(tx, input.groupId, [input.categoryId]);
  const counted = verifyMoney(input, group.currency);
  const isDue = isCounted(input.occurredOn, group.timezone);
  const { id, groupId, baseVersion } = input;
  const now = new Date();
  if (baseVersion === null) {
    await tx.insert(expenses).values({
      id, groupId, ...columns(input, counted, isDue), batchId: input.batchId, importKey: input.importKey, createdBy: actor.id, updatedBy: actor.id, recurringRuleId: opts.ruleId ?? null, createdAt: now, updatedAt: now,
    }).catch((e: unknown) => { throw isTaken(e, 'expenses_import_once') ? new ApiError(409, 'already_imported', 'This row was imported before.') : e; });
  } else {
    await tx.update(expenses).set({ ...columns(input, counted, isDue), updatedBy: actor.id, updatedAt: now, version: baseVersion + 1 }).where(eq(expenses.id, id));
    await tx.delete(expensePayers).where(eq(expensePayers.expenseId, id));
    await tx.delete(expenseShares).where(eq(expenseShares.expenseId, id));
    await tx.delete(expenseItems).where(eq(expenseItems.expenseId, id));
  }
  await writeLines(tx, [{ input, counted }]);
  await applyDelta(tx, groupId, [{ before: before?.counted ? countedExpense(before, group.currency) : null, after: isDue ? counted : null }], before ? 0 : 1);
  const after = await loadExpense(tx, id);
  await log(tx, { groupId, actor, action: baseVersion === null ? 'created' : 'updated', entityType: 'expense', entityId: id, before, after });
  return { expense: after, before, repeated: false };
}

/**
 * Adds many expenses to one group at once, for imports. Rows already in the group are skipped, so the same
 * file can be sent twice. The whole batch is one entry in the history and can be undone together.
 */
export async function addMany(tx: Tx, actor: Actor, groupId: string, batchId: string, list: readonly SaveExpense[]): Promise<{ added: number; skipped: number }> {
  const { group } = await groupForWrite(tx, groupId, actor.id);
  if (list.some((e) => e.groupId !== groupId || e.baseVersion !== null)) throw invalid('Every row must be a new expense in this group.');
  const people = new Map((await tx.select({ id: members.id, name: members.name, active: members.active }).from(members).where(eq(members.groupId, groupId))).map((m) => [m.id, m]));
  await checkCategories(tx, groupId, list.map((e) => e.categoryId));
  const now = Date.now();
  const checked = list.map((input) => {
    checkPeople(input, people, null);
    return { input, counted: verifyMoney(input, group.currency), isDue: isCounted(input.occurredOn, group.timezone) };
  });
  const made = await tx.insert(expenses).values(checked.map(({ input: e, counted, isDue }, i) => ({
    // One millisecond apart keeps rows from the same day in the order of the file.
    id: e.id, groupId, ...columns(e, counted, isDue), batchId, importKey: e.importKey, createdBy: actor.id, updatedBy: actor.id, createdAt: new Date(now + i), updatedAt: new Date(now + i),
  }))).onConflictDoNothing().returning({ id: expenses.id });
  const ids = new Set(made.map((m) => m.id));
  const fresh = checked.filter((c) => ids.has(c.input.id));
  if (fresh.length) {
    await writeLines(tx, fresh);
    await applyDelta(tx, groupId, fresh.map((f) => ({ before: null, after: f.isDue ? f.counted : null })), fresh.length);
    await log(tx, { groupId, actor, action: 'imported', entityType: 'batch', entityId: batchId, after: { count: fresh.length } });
  }
  return { added: fresh.length, skipped: list.length - fresh.length };
}

/** Deleting and restoring share the same checks. Doing either twice changes nothing. */
export async function setDeleted(tx: Tx, actor: Actor, id: string, deleted: boolean, baseVersion: number | null, onDone?: (before: Expense, after: Expense) => Promise<void>): Promise<Expense> {
  const [found] = await tx.select({ groupId: expenses.groupId }).from(expenses).where(eq(expenses.id, id));
  if (!found) throw notFound('That expense');
  const { group } = await groupForWrite(tx, found.groupId, actor.id);
  const before = await loadExpense(tx, id);
  if ((before.deletedAt !== null) === deleted) return before;
  if (baseVersion !== null && before.version !== baseVersion) throw stale(before);
  // While it was deleted its date may have arrived, or the group may have changed to another currency.
  const isDue = isCounted(before.occurredOn, group.timezone);
  const money = countedExpense(before, group.currency);
  await tx.update(expenses).set({ deletedAt: deleted ? new Date() : null, counted: isDue, updatedAt: new Date(), updatedBy: actor.id, version: before.version + 1 }).where(eq(expenses.id, id))
    .catch((e: unknown) => { throw isTaken(e, 'expenses_import_once') ? new ApiError(409, 'already_imported', 'This row was imported again, so the older copy stays deleted.') : e; });
  await applyDelta(tx, before.groupId, [deleted ? { before: before.counted ? money : null, after: null } : { before: null, after: isDue ? money : null }], deleted ? -1 : 1);
  const after = await loadExpense(tx, id);
  await log(tx, { groupId: before.groupId, actor, action: deleted ? 'deleted' : 'restored', entityType: 'expense', entityId: id, before, after });
  await onDone?.(before, after);
  return after;
}

/** Paid something or had a share. Both halves use an index that starts with the member. */
export const involves = (ids: readonly string[]): SQL => {
  const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  return sql`(exists (select 1 from expense_payers x where x.expense_id = ${expenses.id} and x.member_id in (${list})) or exists (select 1 from expense_shares x where x.expense_id = ${expenses.id} and x.member_id in (${list})))`;
};
const recordsOf = (groupId: string, memberId: string) => and(eq(expenses.groupId, groupId), isNull(expenses.deletedAt), involves([memberId]));
export const countRecords = (tx: Reader, groupId: string, memberId: string): Promise<number> => tx.$count(expenses, recordsOf(groupId, memberId));
/** Deletes every expense and payment somebody is in. Each has its own line in the history, so each can be brought back. */
export async function deleteRecords(tx: Tx, actor: Actor, groupId: string, memberId: string): Promise<number> {
  const { group } = await groupForWrite(tx, groupId, actor.id);
  for (let done = 0; ;) {
    const list = await loadExpenses(tx, recordsOf(groupId, memberId), { limit: 500 });
    if (!list.length) return done;
    const now = new Date();
    await tx.update(expenses).set({ deletedAt: now, updatedAt: now, updatedBy: actor.id, version: sql`${expenses.version} + 1` }).where(inArray(expenses.id, list.map((e) => e.id)));
    await applyDelta(tx, groupId, list.map((e) => ({ before: e.counted ? countedExpense(e, group.currency) : null, after: null })), -list.length);
    await log(tx, ...list.map((e) => ({ groupId, actor, action: 'deleted', entityType: 'expense', entityId: e.id, before: e, after: { ...e, deletedAt: now.toISOString(), updatedAt: now.toISOString(), version: e.version + 1 } })));
    done += list.length;
  }
}

/** Takes back everything that was saved together: settling a whole group, or an import. */
export async function undoBatch(tx: Tx, actor: Actor, batchId: string): Promise<string[]> {
  const places = await tx.selectDistinct({ groupId: expenses.groupId }).from(expenses).where(and(eq(expenses.batchId, batchId), isNull(expenses.deletedAt))).orderBy(asc(expenses.groupId));
  if (!places.length) throw notFound('Anything to undo');
  for (const { groupId } of places) {
    const { group } = await groupForWrite(tx, groupId, actor.id);
    const list = await loadExpenses(tx, and(eq(expenses.batchId, batchId), eq(expenses.groupId, groupId), isNull(expenses.deletedAt)));
    if (!list.length) continue;
    if (list.some((e) => e.createdBy !== actor.id)) throw new ApiError(403, 'not_yours', 'Only the person who saved these together can undo them.');
    await tx.update(expenses).set({ deletedAt: new Date(), updatedAt: new Date(), updatedBy: actor.id, version: sql`${expenses.version} + 1` }).where(inArray(expenses.id, list.map((e) => e.id)));
    await applyDelta(tx, groupId, list.map((e) => ({ before: e.counted ? countedExpense(e, group.currency) : null, after: null })), -list.length);
    await log(tx, { groupId, actor, action: 'undone', entityType: 'batch', entityId: batchId, before: { count: list.length } });
  }
  return places.map((p) => p.groupId);
}

type NewRate = Pick<Row, 'rate' | 'rateDate' | 'rateSource'>;
/**
 * Works out what every expense in a group counts as, after the group's currency or some rates changed.
 * `rateFor` returns the rate an expense should have now, or undefined to leave it alone. It goes through the
 * group in pages and writes each page with one statement for each table.
 */
export async function recount(tx: Tx, actor: Actor, groupId: string, currency: string, rateFor: (e: Expense) => NewRate | undefined): Promise<number> {
  let all: Contribution = { balances: [], pairs: [] };
  let changed = 0;
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const page = await loadExpenses(tx, and(eq(expenses.groupId, groupId), gt(expenses.id, after)), { limit: 500, byId: true });
    if (!page.length) break;
    after = page.at(-1)!.id;
    const rows = page.map((e) => {
      const next = rateFor(e) ?? { rate: e.rate, rateDate: e.rateDate, rateSource: e.rateSource };
      const isNew = next.rate !== e.rate || next.rateDate !== e.rateDate || next.rateSource !== e.rateSource;
      if (isNew) changed += 1;
      return { e, next, isNew, money: countedExpense({ ...e, rate: next.rate }, currency) };
    });
    const list = (values: unknown[], type: string) => sql`${sql.param(values)}::${sql.raw(type)}[]`;
    await tx.execute(sql`update expenses e set rate = v.rate, rate_date = v.rate_date, rate_source = v.rate_source, counted_currency = v.currency, counted_minor = v.amount,
        version = e.version + v.is_new::int, updated_at = case when v.is_new then now() else e.updated_at end, updated_by = case when v.is_new then ${actor.id}::uuid else e.updated_by end
      from unnest(${list(rows.map((r) => r.e.id), 'uuid')}, ${list(rows.map((r) => r.next.rate), 'text')}, ${list(rows.map((r) => r.next.rateDate), 'date')}, ${list(rows.map((r) => r.next.rateSource), 'text')},
        ${list(rows.map((r) => r.money.currency), 'text')}, ${list(rows.map((r) => String(r.money.amountMinor)), 'bigint')}, ${list(rows.map((r) => r.isNew), 'boolean')}) as v(id, rate, rate_date, rate_source, currency, amount, is_new)
      where e.id = v.id`);
    for (const [table, pick] of [['expense_payers', 'payers'], ['expense_shares', 'shares']] as const) {
      const lines = rows.flatMap((r) => [...r.money[pick]].map(([memberId, v]) => ({ id: r.e.id, memberId, v: String(v) })));
      await tx.execute(sql`update ${sql.raw(table)} t set counted_minor = v.amount
        from unnest(${list(lines.map((l) => l.id), 'uuid')}, ${list(lines.map((l) => l.memberId), 'uuid')}, ${list(lines.map((l) => l.v), 'bigint')}) as v(expense_id, member_id, amount)
        where t.expense_id = v.expense_id and t.member_id = v.member_id`);
    }
    all = mergeContributions([{ c: all, sign: 1n }, ...rows.filter((r) => r.e.counted && !r.e.deletedAt).map((r) => ({ c: contributionOf(r.money), sign: 1n as const }))]);
    if (page.length < 500) break;
  }
  await replaceTotals(tx, groupId, all);
  return changed;
}

/** Starts counting expenses whose date has arrived. */
export async function countDue(tx: Tx, groupId: string, currency: string, today: string): Promise<number> {
  const due = await loadExpenses(tx, and(eq(expenses.groupId, groupId), eq(expenses.counted, false), isNull(expenses.deletedAt), sql`${expenses.occurredOn} <= ${today}::date`));
  if (!due.length) return 0;
  await tx.update(expenses).set({ counted: true }).where(inArray(expenses.id, due.map((e) => e.id)));
  await applyDelta(tx, groupId, due.map((e) => ({ before: null, after: countedExpense(e, currency) })), 0);
  return due.length;
}
