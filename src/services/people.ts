import type { Group } from '@app/contract';
import { and, eq, sql } from 'drizzle-orm';
import type { Reader } from '../db';
import { friends, members } from '../db/schema';
import { notFound } from '../errors';
import { groupsFor } from './groups';

/**
 * One person can be a member of several groups. Keys: `u_` + account, `f_` + your friend entry, `m_` + a
 * member somebody else added by name. Only the groups you share with them are loaded.
 */
export async function resolvePerson(tx: Reader, userId: string, key: string): Promise<{ name: string; places: { group: Group; memberId: string }[] }> {
  const id = key.slice(2);
  const kind = key[0] as 'u' | 'f' | 'm';
  const [friend] = kind === 'm' ? [] : await tx.select().from(friends).where(and(eq(friends.ownerUserId, userId), eq(kind === 'f' ? friends.id : friends.userId, id)));
  const account = kind === 'u' ? id : friend?.userId ?? null;
  const match = kind === 'm' ? sql`${members.id} = ${id}` : sql`(${members.userId} = ${account}::uuid or ${members.friendId} = ${friend?.id ?? null}::uuid)`;
  const found = await tx.select({ groupId: members.groupId, memberId: members.id, name: members.name }).from(members)
    .where(and(match, sql`(${members.userId} is null or ${members.userId} <> ${userId}::uuid)`, sql`exists (select 1 from members me where me.group_id = ${members.groupId} and me.user_id = ${userId}::uuid and me.active)`));
  const list = await groupsFor(tx, userId, found.map((f) => f.groupId));
  const places = list.map((group) => ({ group, memberId: found.find((f) => f.groupId === group.id)!.memberId }));
  if (!places.length && !friend) throw notFound('That person');
  return { name: friend?.name ?? found[0]!.name, places };
}
