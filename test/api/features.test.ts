import { expenseFromImport, openImport, parseSplitwise, parseTable, readImport, toWire, uuidv7 } from '@app/contract';
import { and, eq, sql } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { categories, groups, notifications } from '../../src/db/schema';
import { alone, sendReminders, tidy } from '../../src/services/jobs';
import { expenseBody, groupBody, makeGroup, setup, type Json } from './helpers';

const TOKEN = 'service-token-for-nexus-1234567890';
const ctx = setup('features', {}, { adminToken: TOKEN, nexus: { url: 'https://nexus.example', appKey: 'app-key' } });

describe('saving many at once', () => {
  it('undoes a settle-up of the whole group together, and only for who made it', async () => {
    const [a, b] = [await ctx.signUp('Ann'), await ctx.signUp('Ben')];
    const g = await makeGroup(ctx, [a, b], ['Cat']);
    const e = expenseBody(g.id, g.m.Ann!, [g.m.Ben!, g.m.Cat!], 1000n);
    await a.put(`/v1/expenses/${e.id}`, e);
    const batchId = uuidv7();
    const pay = ['Ben', 'Cat'].map((n) => expenseBody(g.id, g.m[n]!, [g.m.Ann!], 500n, { kind: 'transfer', splitType: 'exact', inputs: [500n], batchId }));
    expect((await a.post('/v1/transfers', pay)).status).toBe(200);
    expect((await a.get(`/v1/groups/${g.id}`)).body.balances).toEqual([]);
    expect((await b.del(`/v1/batches/${batchId}`)).status).toBe(403);
    const eve = await ctx.signUp('Eve');
    expect((await eve.del(`/v1/batches/${batchId}`)).status).toBe(404);
    expect((await a.del(`/v1/batches/${batchId}`)).body.groupIds).toEqual([g.id]);
    expect((await a.get(`/v1/groups/${g.id}`)).body.balances).toHaveLength(3);
    expect((await a.del(`/v1/batches/${batchId}`)).status).toBe(404);
  });

  it('imports a file once, however many times it is sent', async () => {
    const f = await ctx.signUp('Fred');
    const g = await makeGroup(ctx, [f], ['Gail', 'Hank']);
    const csv = 'Date,Description,Category,Cost,Currency,Fred,Gail,Hank\n\n2026-11-01,Dinner,Dining out,90.00,INR,60.00,-30.00,-30.00\n2026-11-02,"Taxi, late",Taxi,10.01,INR,-5.00,5.00,0.00\n2026-11-02,Payment,Payment,30.00,INR,-30.00,30.00,0.00\n2026-11-31,Bad date,General,1.00,INR,0.5,-0.5,0\n2026-11-03,Total balance, , ,INR,25.00,5.00,-30.00\n';
    const file = parseSplitwise(csv);
    expect([file.people, file.rows.length, file.rejected.map((r) => r.reason)]).toEqual([['Fred', 'Gail', 'Hank'], 3, ['The date is not in the form YYYY-MM-DD.']]);
    const send = () => { const batchId = uuidv7(); return f.post(`/v1/groups/${g.id}/import`, { batchId, expenses: file.rows.map((r) => toWire(expenseFromImport(r, g.id, batchId, ['Fred', 'Gail', 'Hank'].map((n) => g.m[n]!), null))) }); };
    expect((await send()).body).toEqual({ added: 3, skipped: 0 });
    expect((await send()).body).toEqual({ added: 0, skipped: 3 });
    const group = (await f.get(`/v1/groups/${g.id}`)).body;
    expect(Object.fromEntries(group.balances.map((x: Json) => [x.memberId, x.amountMinor]))).toEqual({ [g.m.Fred!]: '2500', [g.m.Gail!]: '500', [g.m.Hank!]: '-3000' });
    expect([group.expenseCount, (await f.get(`/v1/groups/${g.id}/expenses?kind=transfer`)).body.expenses.length]).toEqual([3, 1]);
  });
});

it('reads its own export back into another group, with the same balances', async () => {
  const p = await ctx.signUp('Pia');
  const from = await makeGroup(ctx, [p], ['Quin', 'Rob']);
  const [P, Q, R] = [from.m.Pia!, from.m.Quin!, from.m.Rob!];
  const list = [
    expenseBody(from.id, P, [P, Q, R], 10001n, { description: 'Dinner, late', occurredOn: '2022-04-20' }), expenseBody(from.id, Q, [P, R], 5000n, { description: 'Taxi; airport', occurredOn: '2022-04-21' }),
    expenseBody(from.id, P, [P, Q, R], 900n, { kind: 'income', description: 'Refund', occurredOn: '2022-04-22' }), expenseBody(from.id, R, [P], 2000n, { kind: 'transfer', description: 'Payment', splitType: 'exact', inputs: [2000n], occurredOn: '2022-04-23' }),
    { ...expenseBody(from.id, P, [Q, R], 3000n, { occurredOn: '2022-04-24' }), payers: [{ memberId: P, amountMinor: '1000' }, { memberId: Q, amountMinor: '2000' }] },
  ];
  for (const e of list) expect((await p.put(`/v1/expenses/${e.id}`, e)).status).toBe(200);
  const file = (await p.get(`/v1/groups/${from.id}/export`)).body.data as string;
  const opened = openImport([parseTable(file)], 'INR');
  if (!('guess' in opened)) throw new Error('Taken for a Splitwise file');
  const data = readImport(opened.guess, { currency: 'INR', me: 'Pia', members: ['Pia'] });
  expect([data.rejected, data.rows.map((r) => r.how?.kind).sort()]).toEqual([[], ['expense', 'expense', 'expense', 'income', 'transfer']]);
  const to = await makeGroup(ctx, [p], ['Quin', 'Rob']);
  const batchId = uuidv7();
  expect((await p.post(`/v1/groups/${to.id}/import`, { batchId, expenses: data.rows.map((r) => toWire(expenseFromImport(r, to.id, batchId, data.people.map((n) => to.m[n]!), null))) })).body).toEqual({ added: 5, skipped: 0 });
  const balances = async (g: typeof to) => Object.fromEntries((await p.get(`/v1/groups/${g.id}`)).body.balances.map((b: Json) => [Object.keys(g.m).find((n) => g.m[n] === b.memberId), b.amountMinor]));
  expect(await balances(to)).toEqual(await balances(from));
});

it('marks a group and its lists with the last change, so an unchanged list is not asked for again', async () => {
  const p = await ctx.signUp('Umika');
  const g = await makeGroup(ctx, [p], ['Vik']);
  const marks = async () => { const [o, l] = [(await p.get('/v1/overview')).body.groups[0].changedAt, (await p.get(`/v1/groups/${g.id}/expenses`)).body.changedAt]; expect(l).toBe(o); return o as string; };
  const first = await marks();
  expect(first).toMatch(/^\d{13}$/);
  expect(await marks()).toBe(first);
  const e = expenseBody(g.id, g.m.Umika!, [g.m.Vik!], 100n);
  await p.put(`/v1/expenses/${e.id}`, e);
  const second = await marks();
  expect(Number(second)).toBeGreaterThan(Number(first));
  await p.del(`/v1/expenses/${e.id}`);
  expect(Number(await marks())).toBeGreaterThan(Number(second));
});
describe('looking after a group', () => {
  it('copies people and settings but no expenses', async () => {
    const [i, j] = [await ctx.signUp('Isla'), await ctx.signUp('Jack')];
    const g = await makeGroup(ctx, [i, j], ['Kim']);
    const cat = uuidv7();
    await i.put(`/v1/groups/${g.id}/categories/${cat}`, { name: 'Firewood', icon: 'flame', color: '#B45309' });
    const e = expenseBody(g.id, g.m.Isla!, [g.m.Kim!], 100n, { categoryId: cat });
    expect((await i.put(`/v1/expenses/${e.id}`, e)).status).toBe(200);
    const id = uuidv7();
    const copy = (await j.post(`/v1/groups/${g.id}/clone`, { id, name: 'Goa again' })).body;
    expect([copy.myRole, copy.members.map((m: Json) => m.name), copy.balances, copy.expenseCount, copy.categories.map((c: Json) => c.name)]).toEqual(['owner', ['Isla', 'Jack', 'Kim'], [], 0, ['Firewood']]);
    expect((await i.get(`/v1/groups/${id}`)).body.myRole).toBe('write');
    expect((await j.post(`/v1/groups/${g.id}/clone`, { id, name: 'Goa again' })).body.id).toBe(id);
    // A category belongs to one group, and its expenses survive it.
    const wrong = expenseBody(id, copy.myMemberId, [copy.myMemberId], 100n, { categoryId: cat });
    expect((await j.put(`/v1/expenses/${wrong.id}`, wrong)).status).toBe(422);
    await i.del(`/v1/groups/${g.id}/categories/${cat}`);
    expect((await i.get(`/v1/expenses/${e.id}`)).body.categoryId).toBeNull();
    expect((await ctx.db.select().from(categories).where(eq(categories.id, cat)))[0]!.deletedAt).toBeTruthy();
  });

  it('lets only admins delete, restore, publish and choose roles', async () => {
    const [l, m] = [await ctx.signUp('Lena'), await ctx.signUp('Milo')];
    const g = await makeGroup(ctx, [l, m], ['Nils']);
    for (const r of [m.del(`/v1/groups/${g.id}`), m.post(`/v1/groups/${g.id}/public-link`), m.put(`/v1/groups/${g.id}/members/${g.m.Lena}/role`, { role: 'read' })]) expect((await r).status).toBe(403);
    expect((await l.del(`/v1/groups/${g.id}`)).status).toBe(200);
    expect([(await l.get(`/v1/groups/${g.id}`)).status, (await m.get(`/v1/groups/${g.id}`)).status, (await m.post(`/v1/groups/${g.id}/restore`)).status]).toEqual([404, 404, 404]);
    expect((await l.get('/v1/groups/deleted')).body.map((x: Json) => x.id)).toEqual([g.id]);
    expect((await l.post(`/v1/groups/${g.id}/restore`)).body.id).toBe(g.id);
    const role = (memberId: string, r: string, who = l) => who.put(`/v1/groups/${g.id}/members/${memberId}/role`, { role: r });
    expect((await role(g.m.Nils!, 'owner')).status).toBe(422); // no account
    expect((await role(g.m.Lena!, 'read')).status).toBe(422); // nobody else is an admin yet
    expect((await role(g.m.Milo!, 'read')).status).toBe(200);
    expect((await m.put(`/v1/groups/${g.id}`, groupBody({ baseVersion: 1 }))).status).toBe(403);
    expect((await role(g.m.Milo!, 'owner')).body.myRole).toBe('owner'); // both are admins now
    expect((await m.get('/v1/notifications')).body.notifications[0].kind).toBe('admin');
    expect((await role(g.m.Lena!, 'read', m)).status).toBe(422); // she started the group
    expect((await role(g.m.Lena!, 'write')).body.myRole).toBe('write'); // but can step back herself
    expect((await role(g.m.Milo!, 'write', m)).status).toBe(422); // the last one
    expect((await role(g.m.Milo!, 'read')).status).toBe(403);
  });

  it('changes the rate of many expenses, and the balances with them', async () => {
    const o = await ctx.signUp('Olga');
    const g = await makeGroup(ctx, [o], ['Paul']);
    for (const on of ['2026-10-01', '2026-11-01']) { const e = expenseBody(g.id, g.m.Olga!, [g.m.Paul!], 1000n, { currency: 'USD', rate: '80', rateDate: on, rateSource: 'you', occurredOn: on }); await o.put(`/v1/expenses/${e.id}`, e); }
    const set = (over: object) => o.post(`/v1/groups/${g.id}/rates`, { currency: 'USD', rate: '90', date: '2026-12-01', source: 'you', ...over });
    expect((await set({ from: '2026-10-15' })).body.changed).toBe(1);
    expect((await o.get(`/v1/groups/${g.id}`)).body.debts[0].amountMinor).toBe('170000');
    expect((await set({})).body.changed).toBe(1); // the other one has this rate already
    expect((await o.get(`/v1/groups/${g.id}`)).body.debts[0].amountMinor).toBe('180000');
    expect((await set({ currency: 'INR' })).status).toBe(422);
  });

  it('shows a public page without contact details, until the link is turned off', async () => {
    const q = await ctx.signUp('Qi');
    const g = await makeGroup(ctx, [q], ['<b>Rob</b>']);
    const e = expenseBody(g.id, g.m.Qi!, [g.m['<b>Rob</b>']!], 12300n, { description: 'Call 98765 43210 or rob@example.com' });
    await q.put(`/v1/expenses/${e.id}`, e);
    const { url } = (await q.post(`/v1/groups/${g.id}/public-link`)).body;
    const page = await ctx.app.inject({ url: new URL(url).pathname });
    expect([page.statusCode, page.headers['content-type']]).toEqual([200, 'text/html; charset=utf-8']);
    expect(page.body).toContain('₹123');
    for (const secret of ['98765', 'rob@example', '<b>Rob']) expect(page.body).not.toContain(secret);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect((await q.get(`/v1/groups/${g.id}`)).body.publicLink).toBe(true);
    await q.del(`/v1/groups/${g.id}/public-link`);
    expect((await ctx.app.inject({ url: new URL(url).pathname })).statusCode).toBe(404);
  });

  it('exports an Excel file that holds text as text', async () => {
    const s = await ctx.signUp('Sam');
    const g = await makeGroup(ctx, [s], ['Tia']);
    const e = expenseBody(g.id, g.m.Sam!, [g.m.Tia!], 12345n, { description: '=1+1 & <x>' });
    await s.put(`/v1/expenses/${e.id}`, e);
    const file = (await s.get(`/v1/groups/${g.id}/export?format=xlsx`)).body;
    const zip = unzipSync(Buffer.from(file.data, 'base64'));
    const sheet = Buffer.from(zip['xl/worksheets/sheet1.xml']!).toString();
    expect(sheet).toContain('=1+1 &amp; &lt;x&gt;');
    expect(sheet).toContain('<v>123.45</v>');
    expect(sheet).not.toContain('<f>');
  });
});

describe('Nexus', () => {
  const admin = (url: string, method: 'GET' | 'DELETE' = 'GET', token = TOKEN) => ctx.app.inject({ method, url: `/admin/v1/${url}`, headers: { authorization: `Bearer ${token}` } });
  it('reads users with the service token only, deletes one, and lists who has gone', async () => {
    const u = await ctx.signUp('Uma');
    expect([(await admin('users', 'GET', 'wrong')).statusCode, (await u.get('/admin/v1/users')).status]).toEqual([401, 401]);
    const all = (await admin('users')).json();
    expect(all.total).toBe(all.data.length);
    expect(all.data.find((x: Json) => x.id === u.id)).toMatchObject({ name: 'Uma', email: u.email, phone: null });
    expect(JSON.stringify(all)).not.toContain('scrypt');
    expect((await admin('users?limit=1&search=uma')).json().data).toHaveLength(1);
    expect((await admin(`users/${u.id}`, 'DELETE')).statusCode).toBe(200);
    expect((await admin(`users/${u.id}`, 'DELETE')).statusCode).toBe(404);
    expect((await u.get('/v1/me')).status).toBe(401);
    expect((await admin('users/deleted')).json().data[0]).toMatchObject({ id: u.id, deletedBy: 'admin' });
    expect((await admin('stats')).json().data.deletedUsers).toBe(1);
  });
  it('gives the app its settings', async () => {
    const c = (await ctx.app.inject({ url: '/v1/config' })).json();
    expect(c.platform).toMatchObject({ nexusUrl: 'https://nexus.example', nexusKey: 'app-key' });
    expect(JSON.stringify(c)).not.toContain(TOKEN);
  });
});

describe('background work', () => {
  it('reminds once a week, in the daytime, and only people who want it', async () => {
    const [v, w, x] = [await ctx.signUp('Vic'), await ctx.signUp('Wes'), await ctx.signUp('Xan')];
    const g = await makeGroup(ctx, [v, w, x]);
    const e = expenseBody(g.id, g.m.Vic!, [g.m.Wes!, g.m.Xan!], 1000n, { occurredOn: '2026-12-01' });
    await v.put(`/v1/expenses/${e.id}`, e);
    await x.put(`/v1/groups/${g.id}/reminders`, { enabled: false });
    const at = (t: string) => sendReminders(ctx.services, new Date(t));
    const mine = () => ctx.db.select().from(notifications).where(and(eq(notifications.groupId, g.id), eq(notifications.kind, 'reminder')));
    await at('2026-12-20T20:00:00Z'); // half past one at night in India
    expect(await mine()).toEqual([]);
    await Promise.all([at('2026-12-20T06:00:00Z'), at('2026-12-20T06:00:00Z')]);
    expect((await mine()).map((n) => [n.userId, n.title])).toEqual([[w.id, 'You owe ₹5']]);
    await at('2026-12-26T06:00:00Z');
    expect(await mine()).toHaveLength(1);
    await at('2026-12-27T06:00:00Z');
    expect(await mine()).toHaveLength(2);
  });
  it('runs in one process at a time', async () => {
    let runs = 0;
    const work = () => alone(ctx.pool, 'test', async () => { runs += 1; await new Promise((r) => setTimeout(r, 200)); });
    expect((await Promise.all([work(), work(), work()])).filter(Boolean)).toHaveLength(1);
    expect([await work(), runs]).toEqual([true, 2]);
  });
  it('tidies up without touching anything in use', async () => {
    const before = (await ctx.db.select().from(groups)).length;
    await tidy(ctx.services);
    expect((await ctx.db.select().from(groups)).length).toBe(before);
  });
});

it('tells connected apps about changes, and nobody else', async () => {
  const [y, z] = [await ctx.signUp('Yan'), await ctx.signUp('Zoe')];
  const g = await makeGroup(ctx, [y], ['Q']);
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = ctx.app.server.address() as { port: number };
  const open = async (p: typeof y) => {
    const { ticket } = (await p.post('/v1/live-ticket')).body;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/live?ticket=${ticket}`);
    const got: Json[] = [];
    ws.on('message', (m) => got.push(JSON.parse(String(m))));
    await new Promise((r) => ws.once('open', r));
    return { ws, got };
  };
  const [a, b] = [await open(y), await open(z)];
  const e = expenseBody(g.id, g.m.Yan!, [g.m.Q!], 100n);
  await y.put(`/v1/expenses/${e.id}`, e);
  await expect.poll(() => a.got).toContainEqual({ topic: 'group', groupId: g.id });
  expect(b.got).toEqual([]);
  a.ws.close(); b.ws.close();
  const bad = new WebSocket(`ws://127.0.0.1:${port}/v1/live?ticket=nope`);
  expect(await new Promise((r) => bad.once('close', r))).toBe(4401);
});

it('answers an unchanged list with 304 and compresses long ones', async () => {
  const a = await ctx.signUp('Abby');
  await makeGroup(ctx, [a], Array.from({ length: 20 }, (_, i) => `Person ${i}`));
  const get = (headers: Record<string, string>) => ctx.app.inject({ url: '/v1/overview', headers: { authorization: `Bearer ${a.token}`, ...headers } });
  const first = await get({ 'accept-encoding': 'br' });
  expect(first.headers['content-encoding']).toBe('br');
  const again = await get({ 'if-none-match': first.headers.etag as string });
  expect([again.statusCode, again.body]).toEqual([304, '']);
});

it('has an index behind every foreign key that a delete has to check', async () => {
  const { rows } = await ctx.db.execute(sql`select c.conrelid::regclass::text as t, a.attname as col from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1])`);
  // Erasing an old group deletes its members and categories, and each of them is looked up in all of these.
  expect(rows.map((r) => `${r.t}.${r.col}`)).toEqual([]);
});
