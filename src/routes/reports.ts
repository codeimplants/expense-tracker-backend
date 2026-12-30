import type { Spending, Totals } from '@app/contract';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import type { Db } from '../db';
import { ApiError } from '../errors';
import { groupAccess } from '../permissions';
import { everyExpense } from '../services/expenses';
import { fileName, groupSheets, personSheet, toCsv, toXlsx, type Sheet } from '../services/export';
import { groupFor } from '../services/groups';
import { resolvePerson } from '../services/people';
import { params } from './util';

const zFormat = z.object({ format: z.enum(['csv', 'xlsx']).default('csv') });
const EXPORT_LIMIT = 50_000;
/** CSV travels as text. Excel files are binary, so they travel as base64. */
async function file(name: string, format: 'csv' | 'xlsx', sheets: Sheet[]) {
  return format === 'csv'
    ? { name: fileName(name, 'csv'), mime: 'text/csv', encoding: 'utf8', data: toCsv(sheets) }
    : { name: fileName(name, 'xlsx'), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', encoding: 'base64', data: (await toXlsx(sheets)).toString('base64') };
}
async function all(db: Db, groupId: string) {
  const list = [];
  for await (const page of everyExpense(db, groupId)) {
    list.push(...page);
    if (list.length > EXPORT_LIMIT) throw new ApiError(413, 'too_large', 'This group has too many expenses for one file.');
  }
  return list;
}

export async function reportRoutes(app: FastifyInstance, { db, config }: Services) {
  const heavy = { config: { rateLimit: { max: 20 * config.rateLimitScale, timeWindow: '1 minute' } } };

  /** Spending by month, category, weekday and person. The database adds it up from amounts already in the currency they count in. */
  app.get('/v1/groups/:id/totals', async (req): Promise<Totals> => {
    const { id } = params(req, 'id');
    const { member } = await groupAccess(db, id, req.actor.id, 'read');
    const { rows } = await db.execute<{ currency: string; month: string | null; category_id: string | null; weekday: number | null; is_month: number; is_category: number; is_weekday: number; group_minor: string; mine: string; paid: string; count: number }>(sql`
      with live as (
        select e.id, e.counted_currency as currency, to_char(e.occurred_on, 'YYYY-MM') as month, extract(isodow from e.occurred_on)::int as weekday, e.category_id, case e.kind when 'income' then -1 else 1 end as sign, e.counted_minor
        from expenses e where e.group_id = ${id} and e.deleted_at is null and e.counted and e.kind <> 'transfer')
      select l.currency, l.month, l.category_id, l.weekday, 1 - grouping(l.weekday) as is_weekday, 1 - grouping(l.month) as is_month, 1 - grouping(l.category_id) as is_category, count(*)::int as count,
        sum(l.sign * l.counted_minor)::text as group_minor, sum(l.sign * coalesce(s.counted_minor, 0))::text as mine, sum(l.sign * coalesce(p.counted_minor, 0))::text as paid
      from live l left join expense_shares s on s.expense_id = l.id and s.member_id = ${member.id} left join expense_payers p on p.expense_id = l.id and p.member_id = ${member.id}
      group by grouping sets ((l.currency), (l.currency, l.month), (l.currency, l.category_id), (l.currency, l.weekday)) order by l.month, sum(l.sign * l.counted_minor) desc`);
    const { rows: people } = await db.execute<{ currency: string; member_id: string; paid: string; share: string }>(sql`
      with live as (
        select e.id, e.counted_currency as currency, case e.kind when 'income' then -1 else 1 end as sign
        from expenses e where e.group_id = ${id} and e.deleted_at is null and e.counted and e.kind <> 'transfer'),
      lines as (
        select l.currency, p.member_id, l.sign * p.counted_minor as paid, 0 as share from live l join expense_payers p on p.expense_id = l.id
        union all select l.currency, s.member_id, 0, l.sign * s.counted_minor from live l join expense_shares s on s.expense_id = l.id)
      select currency, member_id, sum(paid)::text as paid, sum(share)::text as share from lines group by currency, member_id order by sum(paid) desc, member_id`);
    const line = (r: (typeof rows)[number]) => ({ groupMinor: BigInt(r.group_minor), mineMinor: BigInt(r.mine) });
    return rows.filter((r) => !r.is_month && !r.is_category && !r.is_weekday).sort((a, b) => b.count - a.count).map((t) => ({
      currency: t.currency, ...line(t), paidMinor: BigInt(t.paid), count: t.count,
      months: rows.filter((r) => r.currency === t.currency && r.is_month).map((r) => ({ month: r.month!, ...line(r) })),
      categories: rows.filter((r) => r.currency === t.currency && r.is_category).map((r) => ({ categoryId: r.category_id, ...line(r) })),
      weekdays: rows.filter((r) => r.currency === t.currency && r.is_weekday).map((r) => ({ weekday: r.weekday!, ...line(r) })).sort((a, b) => a.weekday - b.weekday),
      members: people.filter((p) => p.currency === t.currency).map((p) => ({ memberId: p.member_id, paidMinor: BigInt(p.paid), shareMinor: BigInt(p.share) })),
    }));
  });

  /** What the person asking spent themselves, in all their groups: this month and the twelve before it. */
  app.get('/v1/me/spending', async (req): Promise<Spending> => {
    const { rows } = await db.execute<{ currency: string; day: string | null; month: string | null; category_id: string | null; group_id: string | null; cut: 'day' | 'category' | 'group'; mine: string; paid: string; count: number }>(sql`
      with me as (
        select m.id from members m join groups g on g.id = m.group_id where m.user_id = ${req.actor.id} and m.active and g.deleted_at is null),
      lines as (
        select s.expense_id, s.counted_minor as mine, 0 as paid from expense_shares s where s.member_id in (select id from me)
        union all select p.expense_id, 0, p.counted_minor from expense_payers p where p.member_id in (select id from me)),
      per as (select expense_id, sum(mine) as mine, sum(paid) as paid from lines group by expense_id),
      live as (
        select e.counted_currency as currency, e.occurred_on as day, to_char(e.occurred_on, 'YYYY-MM') as month, e.category_id, e.group_id,
          case e.kind when 'income' then -per.mine else per.mine end as mine, case e.kind when 'income' then -per.paid else per.paid end as paid
        from per join expenses e on e.id = per.expense_id
        where e.deleted_at is null and e.counted and e.kind <> 'transfer' and e.occurred_on >= date_trunc('month', now()) - interval '12 months')
      select currency, day::text as day, month, category_id, group_id, case when grouping(day) = 0 then 'day' when grouping(group_id) = 0 then 'group' else 'category' end as cut,
        sum(mine)::text as mine, sum(paid)::text as paid, count(*)::int as count
      from live group by grouping sets ((currency, day), (currency, month, category_id), (currency, month, group_id)) order by day, month, sum(mine) desc`);
    const found = new Map<string, Spending[number]>();
    const uses = new Map<string, number>();
    for (const r of rows) {
      const at = found.get(r.currency) ?? { currency: r.currency, days: [], categories: [], groups: [] };
      found.set(r.currency, at);
      const mineMinor = BigInt(r.mine);
      if (r.cut === 'day') {
        at.days.push({ day: r.day!, mineMinor, paidMinor: BigInt(r.paid), count: r.count });
        uses.set(r.currency, (uses.get(r.currency) ?? 0) + r.count);
      } else if (r.cut === 'category') at.categories.push({ month: r.month!, categoryId: r.category_id, mineMinor });
      else at.groups.push({ month: r.month!, groupId: r.group_id!, mineMinor });
    }
    return [...found.values()].sort((a, b) => uses.get(b.currency)! - uses.get(a.currency)!);
  });

  app.get('/v1/groups/:id/export', heavy, async (req) => {
    const { id } = params(req, 'id');
    const { format } = zFormat.parse(req.query);
    const group = await groupFor(db, req.actor.id, id);
    return file(group.name, format, groupSheets(group, await all(db, id)));
  });
  app.get('/v1/people/:key/export', heavy, async (req) => {
    const key = z.string().regex(/^[ufm]_[0-9a-f-]{36}$/).parse((req.params as { key?: string }).key);
    const { format } = zFormat.parse(req.query);
    const { name, places } = await resolvePerson(db, req.actor.id, key);
    const withLists = [];
    for (const p of places) withLists.push({ ...p, list: await all(db, p.group.id) });
    return file(name, format, [personSheet(name, withLists)]);
  });
}
