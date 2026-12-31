import type { Role } from '@app/contract';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Reader, Tx } from './db';
import { groups, members } from './db/schema';
import { ApiError, notFound } from './errors';
import { changedAt } from './services/groups';

const RANK: Record<Role, number> = { read: 0, write: 1, owner: 2 };

/**
 * The only way a route gets at a group. Outsiders get the same 404 as for a group that does not exist.
 * `lock` makes writes to one group happen one at a time.
 */
export async function groupAccess(tx: Reader, groupId: string, userId: string, need: Role) {
  const [row] = await tx.select({ group: groups, member: members, changed: changedAt(sql`groups.id`) }).from(groups)
    .innerJoin(members, and(eq(members.groupId, groups.id), eq(members.userId, userId), eq(members.active, true)))
    .where(and(eq(groups.id, groupId), isNull(groups.deletedAt)));
  if (!row) throw notFound('That group');
  if (RANK[row.member.role] < RANK[need]) {
    throw new ApiError(403, 'read_only', need === 'owner' ? 'Only an admin of this group can do that.' : 'You can view this group but not change it.');
  }
  return row;
}

export async function groupForWrite(tx: Tx, groupId: string, userId: string, need: Role = 'write') {
  await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId)).for('update');
  return groupAccess(tx, groupId, userId, need);
}
