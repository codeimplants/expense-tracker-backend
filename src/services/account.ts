import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { activityLog, attachments, comments, deletedUsers, expenses, friends, groups, liveSplits, members, recurringRules, users } from '../db/schema';
import { notFound } from '../errors';
import { log } from './activity';

/**
 * Deletes an account. Every group keeps its history under the member's name, but nothing points at the person
 * any more. Works on whole groups at a time, so it takes a few statements however long the history is.
 */
export async function deleteAccount(db: Db, userId: string, deletedBy: 'self' | 'admin'): Promise<string[]> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    if (!user) throw notFound('That user');
    const mine = await tx.select().from(members).where(eq(members.userId, userId)).orderBy(asc(members.groupId));
    const groupIds = mine.map((m) => m.groupId);
    if (groupIds.length) {
      await tx.select({ id: groups.id }).from(groups).where(inArray(groups.id, groupIds)).orderBy(asc(groups.id)).for('update');
      await tx.update(members).set({ userId: null, friendId: null, role: 'write', updatedAt: new Date(), version: sql`${members.version} + 1` }).where(eq(members.userId, userId));
      await log(tx, ...mine.filter((m) => m.active).map((m) => ({ groupId: m.groupId, actor: { id: null, name: m.name }, action: 'account_deleted', entityType: 'member', entityId: m.id })));
      const left = await tx.select().from(members).where(and(inArray(members.groupId, groupIds), eq(members.active, true), isNotNull(members.userId))).orderBy(asc(members.createdAt));
      const empty = groupIds.filter((id) => !left.some((m) => m.groupId === id));
      if (empty.length) {
        await tx.update(groups).set({ deletedAt: new Date() }).where(inArray(groups.id, empty));
        await tx.update(recurringRules).set({ active: false, pausedReason: 'Nobody in this group has an account.' }).where(inArray(recurringRules.groupId, empty));
      }
      const heirs = groupIds.flatMap((id) => {
        const others = left.filter((m) => m.groupId === id);
        return !others.length || others.some((m) => m.role === 'owner') ? [] : [(others.find((m) => m.role === 'write') ?? others[0]!).id];
      });
      if (heirs.length) await tx.update(members).set({ role: 'owner', version: sql`${members.version} + 1` }).where(inArray(members.id, heirs));
      // People only leave traces in groups they were in, and each of these is indexed by group.
      await tx.update(activityLog).set({ actorUserId: null }).where(and(inArray(activityLog.groupId, groupIds), eq(activityLog.actorUserId, userId)));
      await tx.update(attachments).set({ uploadedBy: null }).where(and(inArray(attachments.groupId, groupIds), eq(attachments.uploadedBy, userId)));
      await tx.update(groups).set({ createdBy: null }).where(and(inArray(groups.id, groupIds), eq(groups.createdBy, userId)));
      await tx.update(expenses).set({ createdBy: null }).where(and(inArray(expenses.groupId, groupIds), eq(expenses.createdBy, userId)));
      await tx.update(expenses).set({ updatedBy: null }).where(and(inArray(expenses.groupId, groupIds), eq(expenses.updatedBy, userId)));
      await tx.update(recurringRules).set({ createdBy: null }).where(and(inArray(recurringRules.groupId, groupIds), eq(recurringRules.createdBy, userId)));
      await tx.delete(liveSplits).where(and(inArray(liveSplits.groupId, groupIds), eq(liveSplits.createdBy, userId)));
    }
    await tx.execute(sql`update members set friend_id = null where friend_id in (select id from friends where owner_user_id = ${userId})`);
    await tx.delete(friends).where(eq(friends.ownerUserId, userId));
    await tx.update(friends).set({ userId: null }).where(eq(friends.userId, userId));
    await tx.update(comments).set({ userId: null }).where(eq(comments.userId, userId));
    await tx.insert(deletedUsers).values({ userId, registeredAt: user.createdAt, deletedBy });
    await tx.delete(users).where(eq(users.id, userId)); // takes sessions, codes, notifications and category memory with it
    return groupIds;
  });
}
