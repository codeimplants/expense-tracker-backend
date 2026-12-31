import { expenseFromTemplate, nextOccurrence, RuleError, todayIn, zSaveRecurring, type Template } from '@app/contract';
import { MoneyError } from '@app/money';
import { and, asc, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { Db, Tx } from '../db';
import { groups, members, recurringRules, recurringRuns } from '../db/schema';
import { ApiError } from '../errors';
import { log, notify } from './activity';
import { tellExpense } from './expense-news';
import { saveExpense } from './expenses';
import type { RateService } from './rates';

export const readTemplate = (json: unknown): Template => zSaveRecurring.shape.template.parse(json);
type Rule = typeof recurringRules.$inferSelect;
export const scheduleOf = (r: Pick<Rule, 'frequency' | 'interval' | 'startOn' | 'untilOn' | 'maxCount'>) =>
  ({ frequency: r.frequency, interval: r.interval, startOn: r.startOn, untilOn: r.untilOn, maxCount: r.maxCount });

/** Somebody still has the group outside their archive. Once everyone has put it away, nothing is added to it. */
const inUse = sql`(select coalesce(bool_or(m.archived_at is null), true) from members m where m.group_id = ${groups.id} and m.active and m.user_id is not null)`;

async function writer(tx: Tx, rule: Rule) {
  const linked = await tx.select({ userId: members.userId, name: members.name, role: members.role }).from(members)
    .where(and(eq(members.groupId, rule.groupId), eq(members.active, true), isNotNull(members.userId))).orderBy(asc(members.createdAt));
  const able = linked.filter((m) => m.role !== 'read');
  return able.find((m) => m.userId === rule.createdBy) ?? able[0];
}

/**
 * Creates every expense that is due. The run row and the expense are written together, and the run's
 * primary key is (rule, date), so two servers or a restart half way through cannot make a second copy.
 */
export async function runDueRules(db: Db, rates: RateService, now = new Date(), onlyRule?: string): Promise<string[]> {
  const horizon = new Date(now.getTime() + 24 * 3600_000).toISOString().slice(0, 10);
  const due = await db.select({ id: recurringRules.id, groupId: recurringRules.groupId, template: recurringRules.template, currency: groups.currency }).from(recurringRules)
    .innerJoin(groups, and(eq(groups.id, recurringRules.groupId), isNull(groups.deletedAt), inUse))
    .where(and(eq(recurringRules.active, true), isNull(recurringRules.deletedAt), lte(recurringRules.nextOn, horizon), onlyRule ? eq(recurringRules.id, onlyRule) : undefined)).limit(500);
  const touched = new Set<string>();

  for (const { id, groupId, template, currency } of due) {
    // A rate somebody typed is kept. Any other rate is looked up again, before the group is locked.
    const t = readTemplate(template);
    const daily = t.rate !== null && t.currency !== currency && t.rateSource !== 'you' ? await rates.get(t.currency, currency) : null;
    for (let step = 0; step < 1000; step++) {
      const again = await db.transaction(async (tx) => {
        // Same order as the routes: the group first, then the rule.
        await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId)).for('update');
        const [rule] = await tx.select().from(recurringRules).where(eq(recurringRules.id, id)).for('update', { skipLocked: true });
        if (!rule || !rule.active || rule.deletedAt || !rule.nextOn || rule.nextOn > todayIn(rule.timezone, now)) return false;
        const { nextOn } = rule;
        const by = await writer(tx, rule);
        try {
          if (!by) throw new ApiError(409, 'no_writer', 'Nobody in this group can add expenses.');
          const made = await tx.transaction(async (inner) => {
            const input = expenseFromTemplate(readTemplate(rule.template), rule.groupId, nextOn);
            const claimed = await inner.insert(recurringRuns).values({ ruleId: rule.id, occursOn: nextOn, expenseId: input.id }).onConflictDoNothing().returning();
            if (!claimed.length) return 0;
            const fields = daily ? { ...input, rate: daily.rate, rateDate: daily.date, rateSource: daily.source } : input;
            const actor = { id: by.userId!, name: `${by.name} (repeating)`, sessionId: '' };
            const { expense } = await saveExpense(inner, actor, fields, { ruleId: rule.id });
            await tellExpense(inner, actor, null, expense, { repeating: true });
            return 1;
          });
          await tx.update(recurringRules).set({ nextOn: nextOccurrence(scheduleOf(rule), nextOn), createdCount: rule.createdCount + made }).where(eq(recurringRules.id, id));
          touched.add(rule.groupId);
          return true;
        } catch (e) {
          if (!(e instanceof ApiError || e instanceof MoneyError || e instanceof RuleError)) throw e;
          await tx.update(recurringRules).set({ active: false, pausedReason: e.message, version: rule.version + 1, updatedAt: new Date() }).where(eq(recurringRules.id, id));
          await log(tx, { groupId: rule.groupId, actor: { id: null, name: 'Repeating expenses' }, action: 'paused', entityType: 'recurring', entityId: id });
          if (by) {
            await notify(tx, [by.userId!], {
              kind: 'recurring', title: 'A repeating expense was paused', body: `“${readTemplate(rule.template).description}”: ${e.message}`,
              groupId: rule.groupId, entityType: 'recurring', entityId: id,
            });
          }
          touched.add(rule.groupId);
          return false;
        }
      });
      if (!again) break;
    }
  }
  return [...touched];
}
