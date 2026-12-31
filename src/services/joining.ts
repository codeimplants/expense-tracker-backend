import { uuidv7, type Role } from '@app/contract';
import { and, eq, isNull } from 'drizzle-orm';
import type { Tx } from '../db';
import { friends, invites, members } from '../db/schema';
import { ApiError } from '../errors';

type Member = typeof members.$inferSelect;
/**
 * Gives somebody with an account their place in a group: the name kept for them, the place they had before, or a new
 * one. Callers hold the group's row lock, have checked that the person is not in it now, and write the history.
 */
export async function takePlace(tx: Tx, { groupId, person, memberId, free, role }: { groupId: string; person: { id: string; name: string }; memberId: string | null; free: readonly Member[]; role: Role }): Promise<{ how: 'claimed' | 'joined'; memberId: string; name: string }> {
  const [former] = await tx.select().from(members).where(and(eq(members.groupId, groupId), eq(members.userId, person.id)));
  if (memberId) {
    const target = free.find((m) => m.id === memberId);
    if (!target) throw new ApiError(409, 'already_claimed', 'Someone has already joined as that person.');
    if (former) throw new ApiError(409, 'former_member', `You were in this group before as ${former.name}. Join without choosing a name to get your place back.`);
    await tx.update(members).set({ userId: person.id, role, updatedAt: new Date(), version: target.version + 1 }).where(eq(members.id, target.id));
    // Links made for this person have done their job.
    await tx.update(invites).set({ revokedAt: new Date() }).where(and(eq(invites.memberId, target.id), isNull(invites.revokedAt)));
    if (target.friendId) await tx.update(friends).set({ userId: person.id, updatedAt: new Date() }).where(and(eq(friends.id, target.friendId), isNull(friends.userId)));
    return { how: 'claimed', memberId: target.id, name: target.name };
  }
  if (former) {
    await tx.update(members).set({ active: true, archivedAt: null, updatedAt: new Date(), version: former.version + 1 }).where(eq(members.id, former.id));
    return { how: 'joined', memberId: former.id, name: former.name };
  }
  const id = uuidv7();
  await tx.insert(members).values({ id, groupId, userId: person.id, name: person.name, role });
  return { how: 'joined', memberId: id, name: person.name };
}
