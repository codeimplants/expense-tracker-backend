import { type DefaultSplit, type Expense, type Template } from '@app/contract';
import { computeShares, countedExpense, MoneyError } from '@app/money';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Actor } from '../context';
import type { Tx } from '../db';
import { activityLog, expensePayers, expenses, expenseShares, groups, invites, members, recurringRules } from '../db/schema';
import { ApiError, invalid, notFound } from '../errors';
import { groupForWrite } from '../permissions';
import { log, plain } from './activity';
import { involves, loadExpenses, writeLines } from './expenses';
import { readTemplate } from './recurring';
import { applyDelta, type Counts } from './totals';

type Split = Pick<Expense, 'amountMinor' | 'splitType' | 'parts' | 'entryMode' | 'payers' | 'shares' | 'items'>;
const mentions = (e: Split, id: string) => [...e.payers, ...e.shares, ...e.items.flatMap((i) => i.members)].some((l) => l.memberId === id);

/** The same lines with `from` as `to`. When both are there, `add` makes one line of the two. */
function joined<T extends { memberId: string }>(lines: readonly T[], from: string, to: string, add: (a: T, b: T) => T): T[] {
  const mine = lines.filter((l) => l.memberId === from || l.memberId === to);
  if (mine.length < 2) return lines.map((l) => (l.memberId === from ? { ...l, memberId: to } : l));
  const one = { ...add(mine[0]!, mine[1]!), memberId: to };
  return lines.flatMap((l) => (l === mine[0] ? [one] : l === mine[1] ? [] : [l]));
}

/** An expense in which two people turn out to be one. What everybody else paid and shares stays the same to the last paisa. */
export function mergePeople<T extends Split>(e: T, from: string, to: string, seed: string): T {
  const both = e.shares.some((s) => s.memberId === from) && e.shares.some((s) => s.memberId === to);
  // Two of the equal shares are one double share.
  const doubled = both && e.splitType === 'equal';
  const shares = joined(doubled ? e.shares.map((s) => ({ ...s, inputValue: 1000n })) : e.shares, from, to, (a, b) => ({
    ...a, amountMinor: a.amountMinor + b.amountMinor, inputValue: a.inputValue === null || b.inputValue === null ? null : a.inputValue + b.inputValue, locked: a.locked || b.locked,
  }));
  const next: T = {
    ...e, shares, splitType: doubled ? 'shares' : e.splitType,
    payers: joined(e.payers, from, to, (a, b) => ({ ...a, amountMinor: a.amountMinor + b.amountMinor })),
    items: e.items.map((i) => ({ ...i, members: joined(i.members, from, to, (a, b) => ({ ...a, weight: a.weight + b.weight })) })),
  };
  if (!both) return next;
  // The leftover paise may land on somebody else, but a tip per person, for one, means something new with a person less.
  let same = false;
  try {
    const again = computeShares({ totalMinor: next.amountMinor, splitType: next.splitType, seed, people: shares, items: next.items, parts: next.parts });
    same = shares.every((s) => { const off = (again.get(s.memberId) ?? 0n) - s.amountMinor; return off <= BigInt(e.shares.length) && -off <= BigInt(e.shares.length); });
  } catch (error) {
    if (!(error instanceof MoneyError)) throw error;
  }
  return same ? next : { ...next, splitType: 'exact', parts: [], items: [], entryMode: 'total', shares: shares.map((s) => ({ ...s, inputValue: s.amountMinor, locked: false })) };
}

/**
 * Makes somebody without an account the same person as `actor`: usually the name an import brought along. Everything
 * under that name becomes the actor's, and the name leaves the group. Nobody can take over a person who joined.
 */
export async function takeOver(tx: Tx, actor: Actor, groupId: string, from: string): Promise<void> {
  const { group, member: me } = await groupForWrite(tx, groupId, actor.id);
  const [person] = await tx.select().from(members).where(and(eq(members.id, from), eq(members.groupId, groupId)));
  if (!person) throw notFound('That person');
  if (group.hidden) throw invalid('This balance is between two people, so they cannot be the same person.');
  if (person.id === me.id) throw invalid('That is already you.');
  // Deleting an account leaves only the name behind, but it is still somebody else.
  const [hadAccount] = person.userId ? [person] : await tx.select({ id: activityLog.id }).from(activityLog)
    .where(and(eq(activityLog.entityId, from), inArray(activityLog.action, ['claimed', 'joined', 'account_deleted']))).limit(1);
  if (hadAccount) throw new ApiError(409, 'has_account', `${person.name} joined with their own account, so they cannot be you.`);

  const to = me.id;
  const now = new Date();
  const inItems = sql`exists (select 1 from expense_items i join expense_item_members im on im.item_id = i.id where i.expense_id = ${expenses.id} and im.member_id = ${from}::uuid)`;
  let [moved, dropped, after] = [0, 0, '00000000-0000-0000-0000-000000000000'];
  for (;;) {
    // Deleted ones too, so they are right when somebody brings them back.
    const page = await loadExpenses(tx, and(eq(expenses.groupId, groupId), gt(expenses.id, after), or(involves([from]), inItems)), { limit: 200, byId: true });
    if (!page.length) break;
    after = page.at(-1)!.id;
    const changes: { before: Counts; after: Counts }[] = [];
    const counts = (e: Expense) => (e.counted && !e.deletedAt ? countedExpense(e, group.currency) : null);
    // A payment between the two would now go from you to yourself.
    const toSelf = page.filter((e) => e.kind === 'transfer' && mentions(e, to) && mentions(e, from));
    const gone = toSelf.filter((e) => !e.deletedAt);
    if (gone.length) {
      await tx.update(expenses).set({ deletedAt: now, updatedAt: now, updatedBy: actor.id, version: sql`${expenses.version} + 1` }).where(inArray(expenses.id, gone.map((e) => e.id)));
      changes.push(...gone.map((e) => ({ before: counts(e), after: null })));
    }
    const kept = page.filter((e) => !toSelf.includes(e)).map((e) => ({ e, next: mergePeople(e, from, to, e.id) }));
    if (kept.length) {
      const ids = kept.map((k) => k.e.id);
      await tx.update(expenses).set({ updatedAt: now, updatedBy: actor.id, version: sql`${expenses.version} + 1` }).where(inArray(expenses.id, ids));
      for (const { e, next } of kept) if (next.splitType !== e.splitType || next.parts !== e.parts) await tx.update(expenses).set({ splitType: next.splitType, parts: plain(next.parts) ?? [], entryMode: next.entryMode }).where(eq(expenses.id, e.id));
      await tx.delete(expensePayers).where(inArray(expensePayers.expenseId, ids));
      await tx.delete(expenseShares).where(inArray(expenseShares.expenseId, ids));
      // The items stay where they are. Only the names on them change, below.
      await writeLines(tx, kept.map(({ next }) => ({ input: { ...next, baseVersion: null, items: [] }, counted: countedExpense(next, group.currency) })));
      changes.push(...kept.map(({ e, next }) => ({ before: counts(e), after: counts(next) })));
    }
    await applyDelta(tx, groupId, changes, -gone.length);
    moved += kept.filter((k) => !k.e.deletedAt).length;
    dropped += gone.length;
    if (page.length < 200) break;
  }
  await tx.execute(sql`insert into expense_item_members (item_id, member_id, weight) select item_id, ${to}::uuid, weight from expense_item_members where member_id = ${from}::uuid
    on conflict (item_id, member_id) do update set weight = expense_item_members.weight + excluded.weight`);
  await tx.execute(sql`delete from expense_item_members where member_id = ${from}::uuid`);

  for (const rule of await tx.select().from(recurringRules).where(eq(recurringRules.groupId, groupId))) {
    const template = readTemplate(rule.template);
    if (mentions({ ...template, items: template.items as Expense['items'] }, from)) {
      await tx.update(recurringRules).set({ template: plain(mergePeople(template as Template & Split, from, to, rule.id)), updatedAt: now, version: rule.version + 1 }).where(eq(recurringRules.id, rule.id));
    }
  }
  const usual = group.defaultSplit as DefaultSplit | null;
  if (usual?.people.some((p) => p.memberId === from)) {
    const split = usual.people.some((p) => p.memberId === to) ? null : { ...usual, people: usual.people.map((p) => (p.memberId === from ? { ...p, memberId: to } : p)) };
    await tx.update(groups).set({ defaultSplit: split, updatedAt: now, version: group.version + 1 }).where(eq(groups.id, groupId));
  }
  await tx.update(invites).set({ revokedAt: now }).where(and(eq(invites.memberId, from), isNull(invites.revokedAt)));
  // Asking twice changes nothing the second time.
  if (!person.active && !moved && !dropped) return;
  await tx.update(members).set({ active: false, friendId: null, updatedAt: now, version: person.version + 1 }).where(eq(members.id, from));
  await log(tx, { groupId, actor, action: 'merged', entityType: 'member', entityId: from, before: { name: person.name }, after: { name: person.name, count: moved } });
}
