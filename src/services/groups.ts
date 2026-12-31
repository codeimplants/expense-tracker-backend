import type { Group, GroupCategory, Member } from '@app/contract';
import { compareIds, debtsFrom } from '@app/money';
import { and, asc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { jsonList, type Reader } from '../db';
import { expenses, groups, members } from '../db/schema';
import { notFound } from '../errors';

const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

export function memberRecord(m: typeof members.$inferSelect): Member {
  const { updatedAt: _u, createdAt: _c, remindedOn: _r, archivedAt: _a, ...rest } = m;
  return rest;
}

/** The newest line of a group's history, found through its index. As text, so it only ever has to be compared. */
export const changedAt = (groupId: SQL) => sql<string | null>`(select (extract(epoch from a.created_at) * 1000)::bigint::text from activity_log a where a.group_id = ${groupId} order by a.created_at desc nulls first limit 1)`;
const PEOPLE = `'id', m.id, 'groupId', m.group_id, 'userId', m.user_id, 'friendId', m.friend_id, 'name', m.name, 'email', m.email, 'phone', m.phone,
  'upiId', coalesce(u.upi_id, m.upi_id), 'defaultWeight', m.default_weight, 'role', m.role, 'active', m.active, 'remindersEnabled', m.reminders_enabled, 'version', m.version`;

/**
 * Full group records with balances and debts, for one user: only the groups they belong to. One query, and it
 * reads running totals, so its cost depends on how many groups and people there are, never on how many expenses.
 */
export async function groupsFor(tx: Reader, userId: string, only?: string | string[]): Promise<Group[]> {
  if (Array.isArray(only) && !only.length) return [];
  const rows = await tx.select({
    group: groups, myMemberId: members.id, myRole: members.role, myArchivedAt: members.archivedAt, changedAt: changedAt(sql`groups.id`),
    joinRequests: sql<number>`case when ${members.role} = 'owner' then (select count(*)::int from join_requests j where j.group_id = groups.id and j.declined_at is null) else 0 end`,
    members: jsonList<Member>(PEOPLE, 'members m left join users u on u.id = m.user_id where m.group_id = groups.id', 'm.created_at, m.id'),
    balances: jsonList<{ memberId: string; currency: string; amountMinor: string }>(
      `'memberId', b.member_id, 'currency', b.currency, 'amountMinor', b.amount_minor::text`, 'group_balances b where b.group_id = groups.id and b.amount_minor <> 0', 'b.currency, b.member_id'),
    pairs: jsonList<{ currency: string; lowId: string; highId: string; lowOwes: string }>(
      `'currency', p.currency, 'lowId', p.low_id, 'highId', p.high_id, 'lowOwes', p.low_owes::text`, 'group_pairs p where p.group_id = groups.id and p.low_owes <> 0 and not groups.simplify_debts', 'p.currency'),
    categories: jsonList<GroupCategory>(`'id', c.id, 'key', c.key, 'name', c.name, 'icon', c.icon, 'color', c.color`, 'categories c where c.group_id = groups.id and c.deleted_at is null', 'c.name'),
  }).from(members).innerJoin(groups, eq(groups.id, members.groupId))
    .where(and(eq(members.userId, userId), eq(members.active, true), isNull(groups.deletedAt), only ? inArray(groups.id, [only].flat()) : undefined))
    .orderBy(asc(groups.createdAt), asc(groups.id));

  return rows.map(({ group, balances: b, pairs: p, myArchivedAt, ...rest }) => {
    const { deletedAt: _d, publicTokenHash, ...g } = group;
    const balances = b.map((x) => ({ ...x, amountMinor: BigInt(x.amountMinor) }));
    const pairs = p.map((x) => ({ ...x, lowOwes: BigInt(x.lowOwes) }));
    return {
      ...g, ...rest, balances, debts: debtsFrom({ balances, pairs }, g.simplifyDebts), publicLink: publicTokenHash !== null,
      defaultSplit: g.defaultSplit as Group['defaultSplit'],
      archivedAt: isoOrNull(myArchivedAt), createdAt: g.createdAt.toISOString(), updatedAt: g.updatedAt.toISOString(),
    };
  });
}

export async function groupFor(tx: Reader, userId: string, id: string): Promise<Group> {
  const [g] = await groupsFor(tx, userId, id);
  if (!g) throw notFound('That group');
  return g;
}

export async function usesRates(tx: Reader, groupId: string): Promise<boolean> {
  const [row] = await tx.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.groupId, groupId), isNotNull(expenses.rate))).limit(1);
  return row !== undefined;
}
export const byId = (a: { id: string }, b: { id: string }) => compareIds(a.id, b.id);
