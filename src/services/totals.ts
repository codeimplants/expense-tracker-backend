import { compareIds, contributionOf, difference, mergeContributions, type Contribution, type CountedExpense } from '@app/money';
import { and, eq, sql } from 'drizzle-orm';
import type { Reader, Tx } from '../db';
import { groupBalances, groupPairs } from '../db/schema';

/**
 * Keeps a group's running totals. Callers hold the group's row lock, so two changes to one group never mix.
 * Reading them costs the same for a group with ten expenses and one with a hundred thousand.
 */
const NOTHING: Contribution = { balances: [], pairs: [] };

async function add(tx: Tx, groupId: string, change: Contribution): Promise<void> {
  if (change.balances.length) {
    await tx.insert(groupBalances).values(change.balances.map((b) => ({ groupId, ...b }))).onConflictDoUpdate({
      target: [groupBalances.groupId, groupBalances.currency, groupBalances.memberId],
      set: { amountMinor: sql`${groupBalances.amountMinor} + excluded.amount_minor` },
    });
  }
  if (change.pairs.length) {
    await tx.insert(groupPairs).values(change.pairs.map((p) => ({ groupId, ...p }))).onConflictDoUpdate({
      target: [groupPairs.groupId, groupPairs.currency, groupPairs.lowId, groupPairs.highId],
      set: { lowOwes: sql`${groupPairs.lowOwes} + excluded.low_owes` },
    });
  }
}

/** `count` is how many live expenses the group gained or lost. */
async function touch(tx: Tx, groupId: string, count: number): Promise<void> {
  await tx.execute(sql`update groups set expense_count = expense_count + ${count},
    last_expense_on = (select max(occurred_on) from expenses where group_id = ${groupId} and deleted_at is null and counted) where id = ${groupId}`);
}

export type Counts = CountedExpense | null;
/** Moves the totals from what an expense added before to what it adds now. Null: it added, or adds, nothing. */
export async function applyDelta(tx: Tx, groupId: string, changes: readonly { before: Counts; after: Counts }[], count: number): Promise<void> {
  const sum = (pick: 'before' | 'after') => mergeContributions(changes.flatMap((c) => (c[pick] ? [{ c: contributionOf(c[pick]), sign: 1n as const }] : [])));
  await add(tx, groupId, difference(sum('before'), sum('after')));
  await touch(tx, groupId, count);
}

/** Replaces the totals. Used after every expense in a group was worked out again. */
export async function replaceTotals(tx: Tx, groupId: string, all: Contribution | null): Promise<void> {
  await tx.delete(groupBalances).where(eq(groupBalances.groupId, groupId));
  await tx.delete(groupPairs).where(eq(groupPairs.groupId, groupId));
  await add(tx, groupId, all ?? NOTHING);
  await touch(tx, groupId, 0);
}

/**
 * Compares the running totals with sums taken from the expenses themselves, inside the database. It returns the
 * groups that differ. There should never be any: the daily job reports them.
 */
export async function findWrongTotals(tx: Reader, since: Date | null, onlyGroup?: string): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    with chosen as (select id from groups where deleted_at is null ${since ? sql`and exists (select 1 from activity_log a where a.group_id = groups.id and a.created_at > ${since.toISOString()}::timestamptz)` : sql``} ${onlyGroup ? sql`and id = ${onlyGroup}` : sql``}),
    live as (select e.id, e.group_id, e.counted_currency as currency, case when e.kind = 'income' then -1 else 1 end as sign from expenses e join chosen c on c.id = e.group_id where e.deleted_at is null and e.counted),
    lines as (
      select l.group_id, l.currency, p.member_id, l.sign * p.counted_minor as amount from live l join expense_payers p on p.expense_id = l.id
      union all select l.group_id, l.currency, s.member_id, -l.sign * s.counted_minor from live l join expense_shares s on s.expense_id = l.id
      union all select b.group_id, b.currency, b.member_id, -b.amount_minor from group_balances b join chosen c on c.id = b.group_id)
    select distinct group_id as id from (select group_id, currency, member_id from lines group by 1, 2, 3 having sum(amount) <> 0) x`);
  return rows.map((r) => r.id);
}

/** Whether a member still owes or is owed anything. Uses the primary key. */
export async function hasBalance(tx: Reader, groupId: string, memberId: string): Promise<boolean> {
  const [b] = await tx.select({ c: groupBalances.currency }).from(groupBalances)
    .where(and(eq(groupBalances.groupId, groupId), eq(groupBalances.memberId, memberId), sql`${groupBalances.amountMinor} <> 0`)).limit(1);
  return b !== undefined;
}

/** A member's balance, or what `memberId` owes `otherId` before debts are simplified. */
export async function currentTotal(tx: Reader, groupId: string, currency: string, memberId: string, otherId?: string): Promise<bigint> {
  if (!otherId) {
    const [b] = await tx.select({ v: groupBalances.amountMinor }).from(groupBalances).where(and(eq(groupBalances.groupId, groupId), eq(groupBalances.currency, currency), eq(groupBalances.memberId, memberId)));
    return b?.v ?? 0n;
  }
  const isLow = compareIds(memberId, otherId) < 0;
  const [lowId, highId] = isLow ? [memberId, otherId] : [otherId, memberId];
  const [p] = await tx.select({ v: groupPairs.lowOwes }).from(groupPairs).where(and(eq(groupPairs.groupId, groupId), eq(groupPairs.currency, currency), eq(groupPairs.lowId, lowId), eq(groupPairs.highId, highId)));
  return p ? (isLow ? p.v : -p.v) : 0n;
}
