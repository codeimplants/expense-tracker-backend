import type { Expense } from '@app/contract';
import { formatMoney } from '@app/money';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Actor } from '../context';
import type { Tx } from '../db';
import { groups, members } from '../db/schema';
import { notify } from './activity';

/** What an expense means for one person: above zero they get money back. Null when they have no part in it. */
function partOf(e: Expense | null, memberId: string): bigint | null {
  if (!e || e.deletedAt) return null;
  const paid = e.payers.find((p) => p.memberId === memberId);
  const share = e.shares.find((s) => s.memberId === memberId);
  if (!paid && !share) return null;
  const net = (paid?.amountMinor ?? 0n) - (share?.amountMinor ?? 0n);
  return e.kind === 'income' ? -net : net;
}

/**
 * Tells everyone with a part in an expense about it, except the person who did it. An edit that leaves somebody's part
 * as it was, such as a new note, says nothing to them. Imports and undoing many at once do not come here.
 */
export async function tellExpense(tx: Tx, actor: Actor, before: Expense | null, after: Expense, opts: { repeating?: boolean } = {}): Promise<void> {
  const people = await tx.select({ id: members.id, userId: members.userId, name: members.name, group: groups.name, hidden: groups.hidden }).from(members)
    .innerJoin(groups, eq(groups.id, members.groupId)).where(and(eq(members.groupId, after.groupId), eq(members.active, true), isNotNull(members.userId)));
  const all = [...after.payers, ...after.shares, ...(before?.payers ?? []), ...(before?.shares ?? [])];
  const names = all.length && after.kind === 'transfer' ? new Map((await tx.select({ id: members.id, name: members.name }).from(members).where(eq(members.groupId, after.groupId))).map((m) => [m.id, m.name])) : new Map<string, string>();
  const money = (v: bigint) => formatMoney(v < 0n ? -v : v, after.currency);
  for (const p of people) {
    if (p.userId === actor.id && !opts.repeating) continue;
    const [was, now] = [partOf(before, p.id), partOf(after, p.id)];
    if (was === null && now === null) continue;
    const sameSize = before?.currency === after.currency && was === now;
    if (sameSize) continue;
    const place = p.hidden ? null : p.group;
    const target = { groupId: after.groupId, entityType: 'expense', entityId: after.id };
    const mine = now === null || now === 0n ? (place ? `In ${place}.` : 'Your balance is up to date.')
      : now < 0n ? (place ? `You owe ${money(now)} in ${place}.` : `You owe ${money(now)}`) : place ? `You get back ${money(now)} in ${place}.` : `You get back ${money(now)}.`;

    if (after.kind === 'transfer') {
      const [from, to] = [after.payers[0]!.memberId, after.shares[0]!.memberId];
      const [amount, other] = [formatMoney(after.amountMinor, after.currency), names.get(p.id === from ? to : from) ?? ''];
      const said = p.id === from ? `You paid ${other} ${amount}.` : p.id === to ? `${other} paid you ${amount}.` : mine;
      await notify(tx, [p.userId!], {
        kind: 'payment', body: said, ...target,
        title: after.deletedAt ? `${actor.name} deleted a payment` : was !== null || before ? `${actor.name} changed a payment` : `${actor.name} recorded a payment`,
      });
      continue;
    }
    const what = after.description;
    await notify(tx, [p.userId!], {
      kind: 'expense', ...target,
      title: opts.repeating ? `${what} was added again` : after.deletedAt ? `${actor.name} deleted ${what}` : before ? `${actor.name} changed ${what}` : `${actor.name} added ${what}`,
      body: now === null && !after.deletedAt ? 'You are not part of it any more.' : mine,
    });
  }
}
