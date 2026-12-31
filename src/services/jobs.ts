import { APP_NAME, LIMITS, todayIn, uuidv7 } from '@app/contract';
import { formatMoney } from '@app/money';
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type pg from 'pg';
import type { Services } from '../context';
import { attachments, expenses, groups, khatas, liveSplits, notifications, otpChallenges, emailTokens, sessions } from '../db/schema';
import { eraseGroups } from './erase';
import { countDue } from './expenses';
import { addKhataDues } from './khata';
import { pruneTries } from './limits';
import { runDueRules } from './recurring';
import { findWrongTotals } from './totals';

/** Runs `work` in only one process at a time. The others skip it and look again later. */
export async function alone(pool: pg.Pool, name: string, work: () => Promise<void>): Promise<boolean> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock(hashtext($1)) as ok', [name]);
    if (!rows[0]!.ok) return false;
    try { await work(); } finally { await client.query('select pg_advisory_unlock(hashtext($1))', [name]); }
    return true;
  } finally {
    client.release();
  }
}

/** Expenses dated in the future start to count when their day arrives in the group's time zone. */
export async function countArrived({ db }: Pick<Services, 'db'>, now = new Date()): Promise<string[]> {
  const horizon = new Date(now.getTime() + 24 * 3600_000).toISOString().slice(0, 10);
  const waiting = await db.select({ id: groups.id, timezone: groups.timezone, on: sql<string>`min(${expenses.occurredOn})` }).from(expenses).innerJoin(groups, eq(groups.id, expenses.groupId))
    .where(and(sql`not ${expenses.counted}`, isNull(expenses.deletedAt), sql`${expenses.occurredOn} <= ${horizon}::date`)).groupBy(groups.id, groups.timezone);
  const touched: string[] = [];
  for (const g of waiting) {
    const today = todayIn(g.timezone, now);
    if (g.on > today) continue;
    const n = await db.transaction(async (tx) => {
      const [group] = await tx.select().from(groups).where(eq(groups.id, g.id)).for('update');
      return countDue(tx, g.id, group!.currency, today);
    });
    if (n) touched.push(g.id);
  }
  return touched;
}

/**
 * Once a week, reminds people who owe money and lets them know in the app and, when it is set up, by email.
 * It waits until a debt is three days old, sends in the daytime where the group is, and each member can turn it off.
 */
export async function sendReminders({ db, mailer, bus, config }: Pick<Services, 'db' | 'mailer' | 'bus' | 'config'>, now = new Date()): Promise<number> {
  const at = now.toISOString();
  const { rows } = await db.execute<{ member_id: string; group_id: string; group_name: string; user_id: string; name: string; email: string | null; owed: { currency: string; amount: string }[] }>(sql`
    with due as (
      select m.id from members m join groups g on g.id = m.group_id
      where m.active and m.reminders_enabled and m.user_id is not null and g.deleted_at is null and m.archived_at is null and not g.hidden
        and (m.reminded_on is null or m.reminded_on <= (${at}::timestamptz at time zone g.timezone)::date - 7)
        and extract(hour from ${at}::timestamptz at time zone g.timezone) between 9 and 19
        and exists (select 1 from group_balances b where b.group_id = m.group_id and b.member_id = m.id and b.amount_minor < 0)
        and exists (select 1 from expense_shares s join expenses e on e.id = s.expense_id where s.member_id = m.id and e.deleted_at is null and e.counted and e.occurred_on <= (${at}::timestamptz at time zone g.timezone)::date - 3)
      order by m.id limit 500 for update of m skip locked)
    update members m set reminded_on = (${at}::timestamptz at time zone g.timezone)::date from due, groups g, users u
    where m.id = due.id and g.id = m.group_id and u.id = m.user_id
    returning m.id as member_id, g.id as group_id, g.name as group_name, u.id as user_id, u.name, u.email,
      (select json_agg(json_build_object('currency', b.currency, 'amount', (-b.amount_minor)::text) order by b.currency) from group_balances b where b.group_id = g.id and b.member_id = m.id and b.amount_minor < 0) as owed`);
  if (!rows.length) return 0;
  const text = (r: (typeof rows)[number]) => r.owed.map((o) => formatMoney(BigInt(o.amount), o.currency)).join(' and ');
  await db.insert(notifications).values(rows.map((r) => ({
    id: uuidv7(), userId: r.user_id, kind: 'reminder', title: `You owe ${text(r)}`, body: `In ${r.group_name}. You can turn these reminders off in the group’s settings.`, groupId: r.group_id, entityType: 'group', entityId: r.group_id, createdAt: new Date(),
  })));
  for (const r of rows) {
    bus.user(r.user_id);
    if (!mailer.configured || !r.email) continue;
    await mailer.send({
      to: r.email, subject: `You owe ${text(r)} in ${r.group_name}`,
      text: `Hello ${r.name},\n\nYou owe ${text(r)} in “${r.group_name}”.\nOpen the group: ${config.webUrl}/group/${r.group_id}\n\nYou can turn weekly reminders off in the group’s settings.\n\n${APP_NAME}`,
    }).catch((e: Error) => console.error('A reminder email failed:', e.message));
  }
  return rows.length;
}

/** Removes what nobody can use any more. */
export async function tidy({ db, storage }: Pick<Services, 'db' | 'storage'>, now = new Date()): Promise<void> {
  const ago = (days: number) => new Date(now.getTime() - days * 86400_000);
  // Photos that were uploaded but never saved with an expense, and pictures a group no longer uses.
  for (;;) {
    const old = await db.select().from(attachments).where(and(isNull(attachments.expenseId), lt(attachments.createdAt, ago(3)), sql`not exists (select 1 from groups g where g.photo_id = ${attachments.id})`)).limit(200);
    for (const a of old) await storage.remove(a.storageKey);
    if (old.length) await db.delete(attachments).where(inArray(attachments.id, old.map((a) => a.id)));
    if (old.length < 200) break;
  }
  await db.delete(sessions).where(lt(sessions.expiresAt, now));
  await db.delete(otpChallenges).where(lt(otpChallenges.expiresAt, ago(1)));
  await db.delete(emailTokens).where(lt(emailTokens.expiresAt, now));
  await db.delete(liveSplits).where(lt(liveSplits.expiresAt, ago(30)));
  await db.delete(notifications).where(lt(notifications.createdAt, ago(180)));
  await db.delete(khatas).where(lt(khatas.deletedAt, ago(LIMITS.khataRestoreDays)));
  await pruneTries(db);
}

export function startJobs(s: Services, pool: pg.Pool): () => void {
  let working = false;
  let nightly = 0;
  const safely = async (what: string, work: () => Promise<unknown>) => { try { await work(); } catch (e) { console.error(`${what} failed and will be tried again:`, e); } };
  const tick = async () => {
    if (working) return;
    working = true;
    await safely('Background work', () => alone(pool, 'jobs', async () => {
      await safely('Repeating expenses', async () => { for (const g of await runDueRules(s.db, s.rates)) s.bus.group(g); });
      await safely('Counting due expenses', async () => { for (const g of await countArrived(s)) s.bus.group(g); });
      await safely('Monthly khata amounts', async () => { for (const u of await addKhataDues(s.db)) { s.bus.khata(u); s.bus.user(u); } });
      await safely('Reminders', () => sendReminders(s));
      await s.push.deliver();
      if (Date.now() - nightly < 24 * 3600_000) return;
      nightly = Date.now();
      await safely('Tidying', () => tidy(s));
      await safely('Erasing deleted groups', () => eraseGroups(s));
      await safely('Checking totals', async () => {
        const wrong = await findWrongTotals(s.db, new Date(Date.now() - 2 * 86400_000));
        if (wrong.length) console.error(`Running totals do not match the expenses in ${wrong.length} groups. Run "npm run audit -- --fix". First group: ${wrong[0]}`);
      });
    }));
    working = false;
  };
  void tick();
  const timer = setInterval(() => void tick(), 60_000);
  return () => clearInterval(timer);
}
