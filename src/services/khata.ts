import { addDays, monthLater, todayIn, uuidv7 } from '@app/contract';
import { formatMoney } from '@app/money';
import { and, eq, isNotNull, isNull, lte } from 'drizzle-orm';
import type { Db } from '../db';
import { khataEntries, khatas, users } from '../db/schema';
import { notify } from './activity';

/**
 * Adds the monthly amounts whose day has come where the person lives. Months that were missed are added too, each on its
 * own date. A month that was already added is not added again. Returns the people whose khata changed.
 */
export async function addKhataDues(db: Db, now = new Date(), /** Just saved by its owner, who needs no message about it. */ only?: string): Promise<string[]> {
  const horizon = new Date(now.getTime() + 24 * 3600_000).toISOString().slice(0, 10);
  const due = await db.select({ id: khatas.id, timezone: users.timezone }).from(khatas).innerJoin(users, eq(users.id, khatas.userId))
    .where(and(isNotNull(khatas.nextDueOn), lte(khatas.nextDueOn, horizon), isNull(khatas.archivedAt), isNull(khatas.deletedAt), only ? eq(khatas.id, only) : undefined)).limit(500);
  const touched = new Set<string>();
  for (const { id, timezone } of due) {
    const today = todayIn(timezone, now);
    await db.transaction(async (tx) => {
      const [k] = await tx.select().from(khatas).where(eq(khatas.id, id)).for('update');
      if (!k || k.deletedAt || k.archivedAt || !k.nextDueOn || k.monthlyMinor === null || k.nextDueOn > today) return;
      const dates: string[] = [];
      let next = k.nextDueOn;
      for (; next <= today; next = monthLater(next, k.dueDay ?? Number(next.slice(8)))) dates.push(next);
      const added = await tx.insert(khataEntries).values(dates.map((on) => ({ id: uuidv7(), khataId: id, kind: 'due' as const, amountMinor: k.monthlyMinor!, occurredOn: on, note: null, counted: true, autoOn: on })))
        .onConflictDoNothing().returning({ on: khataEntries.autoOn });
      // The version stays, so an edit somebody is making at this moment does not clash with the calendar.
      await tx.update(khatas).set({ nextDueOn: next }).where(eq(khatas.id, id));
      touched.add(k.userId);
      const recent = added.some((a) => a.on! >= addDays(today, -3));
      if (recent && !only) await notify(tx, [k.userId], { kind: 'khata', title: `${k.name}: ${formatMoney(k.monthlyMinor, k.currency)} is due`, body: 'Added to your khata for this month.', entityType: 'khata', entityId: id });
    });
  }
  return [...touched];
}
