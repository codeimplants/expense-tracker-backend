import { addDays, checkTemplate, nextOccurrence, todayIn, zSaveRecurring } from '@app/contract';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Services } from '../context';
import { members, recurringRules, recurringRuns } from '../db/schema';
import { idTaken, invalid, notFound, stale } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log, plain } from '../services/activity';
import { readTemplate, runDueRules, scheduleOf } from '../services/recurring';
import { params, zVersionQuery } from './util';

type Rule = typeof recurringRules.$inferSelect;
const summary = (r: Rule) => {
  const t = readTemplate(r.template);
  return {
    id: r.id, groupId: r.groupId, ...scheduleOf(r), createdCount: r.createdCount, nextOn: r.nextOn, timezone: r.timezone, active: r.active, pausedReason: r.pausedReason, version: r.version,
    description: t.description, categoryId: t.categoryId, amountMinor: t.amountMinor, currency: t.currency, splitType: t.splitType, template: t,
  };
};

export async function recurringRoutes(app: FastifyInstance, { db, bus, rates }: Services) {
  app.get('/v1/groups/:id/recurring', async (req) => {
    const { id } = params(req, 'id');
    await groupAccess(db, id, req.actor.id, 'read');
    return (await db.select().from(recurringRules).where(and(eq(recurringRules.groupId, id), isNull(recurringRules.deletedAt))).orderBy(asc(recurringRules.nextOn)).limit(200)).map(summary);
  });

  app.put('/v1/recurring/:id', async (req) => {
    const { id } = params(req, 'id');
    const { baseVersion, groupId, template, ...body } = zSaveRecurring.parse(req.body);
    const { actor } = req;
    if (body.untilOn && body.untilOn < body.startOn) throw invalid('The end date is before the first date.');
    await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, groupId, actor.id);
      checkTemplate(template, groupId, group.currency);
      const inGroup = new Map((await tx.select().from(members).where(eq(members.groupId, groupId))).map((m) => [m.id, m]));
      for (const l of [...template.payers, ...template.shares, ...template.items.flatMap((i) => i.members)]) {
        if (!inGroup.get(l.memberId)?.active) throw invalid('Someone in this expense is not in the group.');
      }
      const [row] = await tx.select().from(recurringRules).where(eq(recurringRules.id, id)).for('update');
      if (row && row.groupId !== groupId) throw idTaken();
      const values = { ...body, template: plain(template), pausedReason: null };
      const note = { description: template.description, frequency: body.frequency, interval: body.interval };
      if (baseVersion === null) {
        if (row) return;
        await tx.insert(recurringRules).values({ id, groupId, createdBy: actor.id, nextOn: body.startOn, ...values });
        await log(tx, { groupId, actor, action: 'created', entityType: 'recurring', entityId: id, after: note });
        return;
      }
      if (!row || row.deletedAt) throw notFound('That repeating expense');
      if (row.version !== baseVersion) throw stale(summary(row));
      const [last] = await tx.select().from(recurringRuns).where(eq(recurringRuns.ruleId, id)).orderBy(desc(recurringRuns.occursOn)).limit(1);
      // Never repeat a date that was already created. After a pause, skip what was missed.
      const after = [last?.occursOn ?? '0000-01-01', row.active ? '0000-01-01' : addDays(todayIn(body.timezone), -1)].sort().at(-1)!;
      await tx.update(recurringRules).set({ ...values, nextOn: nextOccurrence(scheduleOf(body), after), version: row.version + 1, updatedAt: new Date() }).where(eq(recurringRules.id, id));
      await log(tx, { groupId, actor, action: row.active && !body.active ? 'paused' : 'updated', entityType: 'recurring', entityId: id, after: note });
    });
    await runDueRules(db, rates, new Date(), id);
    bus.group(groupId);
    const [saved] = await db.select().from(recurringRules).where(eq(recurringRules.id, id));
    return summary(saved!);
  });

  app.delete('/v1/recurring/:id', async (req) => {
    const { id } = params(req, 'id');
    const { version } = zVersionQuery.parse(req.query);
    const [r] = await db.select().from(recurringRules).where(eq(recurringRules.id, id));
    if (!r) throw notFound('That repeating expense');
    await db.transaction(async (tx) => {
      await groupForWrite(tx, r.groupId, req.actor.id);
      const [row] = await tx.select().from(recurringRules).where(eq(recurringRules.id, id)).for('update');
      if (row!.deletedAt) return;
      if (version !== null && row!.version !== version) throw stale(summary(row!));
      await tx.update(recurringRules).set({ deletedAt: new Date(), active: false, version: row!.version + 1 }).where(eq(recurringRules.id, id));
      await log(tx, { groupId: r.groupId, actor: req.actor, action: 'deleted', entityType: 'recurring', entityId: id, before: { description: readTemplate(r.template).description } });
    });
    bus.group(r.groupId);
    return { ok: true };
  });
}
