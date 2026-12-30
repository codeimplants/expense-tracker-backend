import { LIMITS } from '@app/contract';
import { and, asc, eq, inArray, lt } from 'drizzle-orm';
import type { Services } from '../context';
import {
  activityLog, attachments, categories, categoryMemory, comments, expenses, friends, groupBalances, groupNotes, groupPairs, groups, invites, joinRequests, liveSplits, members, notifications, recurringRules, recurringRuns,
} from '../db/schema';

/**
 * Erases groups that were deleted more than 90 days ago, with everything in them: expenses, payments, comments, notes,
 * history, people's names and receipt photos. Nothing can bring them back.
 */
export async function eraseGroups({ db, storage }: Pick<Services, 'db' | 'storage'>, now = new Date()): Promise<number> {
  const old = lt(groups.deletedAt, new Date(now.getTime() - LIMITS.restoreDays * 86400_000));
  let erased = 0;
  for (const { id } of await db.select({ id: groups.id }).from(groups).where(old).orderBy(asc(groups.deletedAt)).limit(500)) {
    try {
      // The photos go first. If something fails after that, the group is still listed and the next run finishes it.
      for (const a of await db.select({ key: attachments.storageKey }).from(attachments).where(eq(attachments.groupId, id))) await storage.remove(a.key);
      await db.transaction(async (tx) => {
        const [still] = await tx.select({ id: groups.id }).from(groups).where(and(eq(groups.id, id), old)).for('update');
        if (!still) return;
        const inGroup = tx.select({ id: expenses.id }).from(expenses).where(eq(expenses.groupId, id));
        await tx.delete(comments).where(inArray(comments.expenseId, inGroup));
        await tx.delete(attachments).where(eq(attachments.groupId, id));
        await tx.delete(expenses).where(eq(expenses.groupId, id)); // takes who paid, shares and items with it
        await tx.delete(recurringRuns).where(inArray(recurringRuns.ruleId, tx.select({ id: recurringRules.id }).from(recurringRules).where(eq(recurringRules.groupId, id))));
        await tx.delete(categoryMemory).where(inArray(categoryMemory.categoryId, tx.select({ id: categories.id }).from(categories).where(eq(categories.groupId, id))));
        for (const table of [recurringRules, liveSplits, invites, joinRequests, groupNotes, notifications, activityLog, groupBalances, groupPairs, categories, members]) await tx.delete(table).where(eq(table.groupId, id));
        await tx.update(friends).set({ directGroupId: null }).where(eq(friends.directGroupId, id));
        await tx.delete(groups).where(eq(groups.id, id));
        erased++;
      });
    } catch (e) {
      console.error(`Group ${id} could not be erased and will be tried again:`, e);
    }
  }
  return erased;
}
