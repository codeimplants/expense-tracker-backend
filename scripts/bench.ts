// Measures the API with a large history: 1,000 groups, one of them with 100,000 expenses. Uses its own database on the
// development server and removes it at the end. Run "npm run db" first, or it starts PostgreSQL itself.
// "npm run bench -- --small" has 5,000 expenses in the large group instead, and takes a few seconds.
import { uuidv7 } from '@app/contract';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { tmpdir } from 'node:os';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { ensureDatabase, migrateDb, openDb } from '../src/db';
import { createServices } from '../src/services';
import { eraseGroups } from '../src/services/erase';
import { recount } from '../src/services/expenses';
import { findWrongTotals } from '../src/services/totals';

// @ts-expect-error plain JavaScript helper
const { startDb, DB_PORT } = await import('./db.mjs');
const { stop } = await startDb();
const BIG = process.argv.includes('--small') ? 5_000 : 100_000;
const name = 'expense_bench';
const server = `postgres://postgres:postgres@127.0.0.1:${DB_PORT}`;
const drop = async () => { const c = new pg.Client({ connectionString: `${server}/postgres` }); await c.connect(); await c.query(`drop database if exists ${name} with (force)`); await c.end(); };
await drop();
await ensureDatabase(`${server}/${name}`);
const { db, pool, close } = openDb(`${server}/${name}`, 10);
// Counts what reaches the database, so a route that asks once for each row stands out.
let asked = 0;
pool.on('connect', (client) => { const real = client.query.bind(client) as (...a: unknown[]) => unknown; client.query = ((...a: unknown[]) => { asked += 1; return real(...a); }) as typeof client.query; });
await migrateDb(db);
const { rows: loose } = await db.execute<{ at: string }>(sql`
  select c.conrelid::regclass || ' (' || string_agg(a.attname, ', ') || ')' as at from pg_constraint c join unnest(c.conkey) k on true join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k
  where c.contype = 'f' and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and (i.indkey::int2[])[0:cardinality(c.conkey) - 1] = c.conkey) group by c.oid, c.conrelid order by 1`);
console.log(`References without an index: ${loose.map((l) => l.at).join(', ') || 'none'}`);
const config = { ...loadConfig({ APP_SECRET: 'bench-secret-bench-secret-bench-secret', DATABASE_URL: `${server}/${name}`, LOG: 'off', RATES_URL: 'off', RATE_LIMIT_SCALE: '100000' }), uploadDir: tmpdir() };
const services = createServices(config, db);
await services.bus.open();
const app = await buildApp(services);

const user = await services.auth.signUp({ name: 'Bench', email: 'bench@example.com', password: 'correct horse' });
const { accessToken } = await services.auth.start(user, 'bench');
const big = uuidv7();
const filled = Date.now();
// Fills the tables directly, with constraint checks off, because going through the API would take an hour.
const fill = new pg.Client({ connectionString: `${server}/${name}` });
await fill.connect();
for (const q of [
  'set session_replication_role = replica', "set synchronous_commit = off", "set work_mem = '128MB'",
  `create temp table g as select n, case when n = 0 then '${big}'::uuid else gen_random_uuid() end as id from generate_series(0, 999) n`,
  `insert into groups (id, name, type, currency, color, created_by) select id, 'Group ' || n, 'trip', 'INR', '#4F46E5', '${user}' from g`,
  // The user is in the big group and 49 others. Everyone else's groups are there to make the tables large.
  `create temp table p as select g.n, g.id as group_id, k, gen_random_uuid() as id from g cross join generate_series(0, 5) k`,
  `insert into members (id, group_id, user_id, name) select id, group_id, case when k = 0 and n < 50 then '${user}'::uuid end, 'Person ' || k from p`,
  'create index on p (n, k)', 'analyze p',
  `create temp table x as select i, gen_random_uuid() as id, case when i <= ${BIG} then 0 else 1 + i % 999 end as n, (600 * (1 + i % 50))::bigint as amount from generate_series(1, ${BIG * 1.5}) i`,
  `insert into expenses (id, group_id, kind, description, amount_minor, currency, split_type, occurred_on, counted_currency, counted_minor, created_by, created_at)
    select x.id, g.id, 'expense', (array['Dinner','Taxi','Groceries','Rent','Coffee','Fuel'])[1 + x.i % 6] || ' ' || x.i, x.amount, 'INR', 'equal', date '2026-12-29' - (x.i % 1500), 'INR', x.amount, '${user}', now() - make_interval(secs => x.i) from x join g on g.n = x.n`,
  'insert into expense_payers (expense_id, member_id, amount_minor, counted_minor) select x.id, p.id, x.amount, x.amount from x join p on p.n = x.n and p.k = x.i % 5',
  'insert into expense_shares (expense_id, member_id, input_value, amount_minor, counted_minor) select x.id, p.id, 1, x.amount / 6, x.amount / 6 from x join p on p.n = x.n',
  "insert into activity_log (id, group_id, actor_name, action, entity_type, entity_id, created_at) select gen_random_uuid(), group_id, 'Bench', 'created', 'expense', id, created_at from expenses",
  `insert into group_balances (group_id, currency, member_id, amount_minor) select p.group_id, 'INR', p.id, sum(case when p.k = x.i % 5 then x.amount else 0 end - x.amount / 6) from x join p on p.n = x.n group by 1, 3`,
  'update groups g set expense_count = c.n, last_expense_on = c.d from (select group_id, count(*) n, max(occurred_on) d from expenses group by 1) c where c.group_id = g.id',
  // One bill in ten is itemized, and a few are being split live.
  "insert into expense_items (id, expense_id, position, name, kind, amount_minor) select gen_random_uuid(), id, 0, 'Pizza', 'item', amount from x where i % 10 = 0",
  'insert into expense_item_members (item_id, member_id, weight) select t.id, p.id, 1 from expense_items t join x on x.id = t.expense_id join p on p.n = x.n',
  `insert into live_splits (id, group_id, created_by, title, currency, token_hash, expires_at) select gen_random_uuid(), '${big}', '${user}', 'Bill ' || k, 'INR', 'h' || k, now() + interval '1 day' from generate_series(1, 20) k`,
  "insert into live_split_items (id, live_split_id, position, name, kind, amount_minor) select gen_random_uuid(), id, 0, 'Pizza', 'item', 900 from live_splits",
  'vacuum analyze',
]) await fill.query(q);
await fill.end();
console.log(`Filled 1,000 groups, ${(BIG * 1.5).toLocaleString('en')} expenses and ${(BIG * 9).toLocaleString('en')} shares in ${((Date.now() - filled) / 1000).toFixed(1)} s.\n`);

const headers = { authorization: `Bearer ${accessToken}` };
const [me, other] = (await db.execute<{ id: string }>(sql`select id from members where group_id = ${big} order by name`)).rows.map((r) => r.id) as [string, string];
const newExpense = () => {
  const id = uuidv7();
  return { id, groupId: big, kind: 'expense', description: 'New', categoryId: null, amountMinor: '1000', currency: 'INR', rate: null, rateDate: null, rateSource: null, splitType: 'exact', occurredOn: '2026-12-29', notes: null,
    payers: [{ memberId: me, amountMinor: '1000' }], shares: [{ memberId: other, inputValue: '1000', amountMinor: '1000' }], items: [], baseVersion: null };
};
const report = (label: string, times: number[], bytes: number, queries: number) => {
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(times.length * q))]!.toFixed(1).padStart(7);
  console.log(`${label.padEnd(46)} median ${at(0.5)} ms   95% ${at(0.95)} ms   ${(bytes / 1024).toFixed(1).padStart(7)} KB  ${String(queries).padStart(3)} queries`);
};
async function time(label: string, n: number, run: () => Promise<{ statusCode: number; body: string }>) {
  const times: number[] = [];
  let [bytes, queries] = [0, 0];
  for (let i = -3; i < n; i++) {
    asked = 0;
    const t = performance.now();
    const res = await run();
    if (res.statusCode !== 200) throw new Error(`${label}: ${res.statusCode} ${res.body.slice(0, 300)}`);
    if (i >= 0) times.push(performance.now() - t);
    bytes = res.body.length;
    queries = asked;
  }
  report(label, times, bytes, queries);
}
const get = (url: string) => () => app.inject({ url, headers });
await time('Overview (50 groups)', 40, get('/v1/overview'));
await time('The large group', 40, get(`/v1/groups/${big}`));
await time('First page of its expenses', 40, get(`/v1/groups/${big}/expenses`));
const deep = `2023-01-15~2026-12-01T00:00:00.000Z~${uuidv7()}`;
await time('A page from years back', 40, get(`/v1/groups/${big}/expenses?before=${encodeURIComponent(deep)}`));
await time('Activity', 40, get('/v1/activity'));
await time('Add an expense to it', 60, () => { const b = newExpense(); return app.inject({ method: 'PUT', url: `/v1/expenses/${b.id}`, headers, payload: b }); });
await time('Search, common word', 6, get('/v1/search?q=dinner'));
await time('Search, nothing found', 6, get('/v1/search?q=zzzz'));
await time('Totals of the large group', 6, get(`/v1/groups/${big}/totals`));
await time('The sums behind one balance', 30, get(`/v1/groups/${big}/explain?memberId=${me}&currency=INR`));
await time('What one person owes another', 20, get(`/v1/groups/${big}/explain?memberId=${me}&otherId=${other}&currency=INR`));
await time('Your spending, ever', 6, get('/v1/me/spending'));
await time('Notifications', 20, get('/v1/notifications'));
await time('Expenses one person is in', 20, get(`/v1/groups/${big}/expenses?memberId=${other}`));
// Somebody who was added a moment ago and is in one expense.
const guest = uuidv7();
await db.execute(sql`insert into members (id, group_id, name) values (${guest}, ${big}, 'Guest')`);
const one = { ...newExpense(), shares: [{ memberId: guest, inputValue: '1000', amountMinor: '1000' }], occurredOn: '2020-01-01' };
await app.inject({ method: 'PUT', url: `/v1/expenses/${one.id}`, headers, payload: one });
await time('Expenses of somebody who has one', 20, get(`/v1/groups/${big}/expenses?memberId=${guest}`));
await time('The sums behind that one', 20, get(`/v1/groups/${big}/explain?memberId=${guest}&currency=INR`));
await time('History of an expense', 20, get(`/v1/activity?entityId=${one.id}`));
const old = (await db.execute<{ id: string }>(sql`select id from expenses where group_id = ${big} order by created_at limit 1`)).rows[0]!.id;
await time('History of an old expense', 20, get(`/v1/activity?entityId=${old}`));
await time('One expense', 20, get(`/v1/expenses/${old}`));
await time('How many records somebody has', 10, get(`/v1/groups/${big}/members/${other}/records`));
await time('Bills being split live (20)', 20, get(`/v1/groups/${big}/live-splits`));
const mid = (await db.execute<{ id: string }>(sql`select g.id from groups g join members m on m.group_id = g.id and m.user_id = ${user} where g.id <> ${big} limit 1`)).rows[0]!.id;
await time('Export of a small group', 5, get(`/v1/groups/${mid}/export`));
await time('Settling 20 payments at once', 5, () => app.inject({ method: 'POST', url: '/v1/transfers', headers, payload: Array.from({ length: 20 }, () => ({ ...newExpense(), kind: 'transfer', description: 'Payment' })) }));
await time('Importing 500 rows', 3, () => app.inject({ method: 'POST', url: `/v1/groups/${big}/import`, headers, payload: { batchId: uuidv7(), expenses: Array.from({ length: 500 }, () => { const e = newExpense(); return { ...e, importKey: e.id }; }) } }));
{
  asked = 0;
  const from = performance.now();
  const res = await app.inject({ method: 'POST', url: `/v1/groups/${big}/members/${guest}/take-over`, headers, payload: {} });
  report('“This is me” with one record', [performance.now() - from], res.body.length, asked);
}

const many = async (label: string, n: number, at: number, run: () => Promise<{ statusCode: number }>) => {
  const t = performance.now();
  let left = n;
  await Promise.all(Array.from({ length: at }, async () => { while (left-- > 0) if ((await run()).statusCode !== 200) throw new Error(label); }));
  console.log(`${label.padEnd(46)} ${Math.round(n / ((performance.now() - t) / 1000))} requests a second, ${at} at a time, one process`);
};
console.log('');
await many('Overview', 800, 50, get('/v1/overview'));
await many('First page of expenses', 800, 50, get(`/v1/groups/${big}/expenses`));
await many('Adding to one group', 300, 50, () => { const b = newExpense(); return app.inject({ method: 'PUT', url: `/v1/expenses/${b.id}`, headers, payload: b }); });

let t = performance.now();
const wrong = await findWrongTotals(db, null);
console.log(`\nChecked every running total against its expenses in ${((performance.now() - t) / 1000).toFixed(1)} s: ${wrong.length} wrong.`);
const eraseOne = async () => {
  await db.execute(sql`update groups set deleted_at = now() - interval '91 days' where id = (select id from groups where id <> ${big} limit 1)`);
  t = performance.now();
  await eraseGroups(services);
  console.log(`Erased an old group with ${BIG / 2000} expenses in ${(performance.now() - t).toFixed(0)} ms.`);
};
await eraseOne();
if (process.argv.includes('--recount')) {
  t = performance.now();
  await db.transaction((tx) => recount(tx, { id: user, name: 'Bench', sessionId: '' }, big, 'INR', () => undefined));
  console.log(`Recounted the large group in ${((performance.now() - t) / 1000).toFixed(1)} s.`);
}
await app.close();
await services.bus.close();
await close();
await drop();
await stop?.();
