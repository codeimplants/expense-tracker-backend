import { uuidv7 } from '@app/contract';
import { describe, expect, it } from 'vitest';
import { edit, expenseBody, groupBody, makeGroup, setup, type Json } from './helpers';

const rates = { enabled: true, get: async (from: string) => (from === 'USD' ? { rate: '83.125', date: '2026-12-29', source: 'test' } : null) };
const ctx = setup('expenses', { rates });
const balance = (g: Json, member: string, currency = 'INR') => g.balances.find((b: Json) => b.memberId === member && b.currency === currency)?.amountMinor ?? '0';

describe('expenses', () => {
  it('keeps the split type and inputs, and works balances out exactly', async () => {
    const a = await ctx.signUp('Ann');
    const g = await makeGroup(ctx, [a], ['Bob', 'Cy']);
    const [A, B, C] = [g.m.Ann!, g.m.Bob!, g.m.Cy!];
    const id = '01900000-0000-7000-8000-000000000001';
    const body = expenseBody(g.id, A, [A, B, C], 100000n, { id, splitType: 'shares', inputs: [1000n, 2000n, 4000n] });
    const saved = (await a.put(`/v1/expenses/${id}`, body)).body;
    expect(saved.splitType).toBe('shares');
    expect(saved.shares.map((s: Json) => [s.memberId, s.inputValue, s.amountMinor])).toEqual([[A, '1000', '14286'], [B, '2000', '28571'], [C, '4000', '57143']]);
    const group = (await a.get(`/v1/groups/${g.id}`)).body;
    expect([A, B, C].map((m) => balance(group, m))).toEqual(['85714', '-28571', '-57143']);
    expect(group.debts).toHaveLength(2);
  });

  it('rejects shares that the engine does not agree with', async () => {
    const d = await ctx.signUp('Dee');
    const g = await makeGroup(ctx, [d], ['Eli']);
    const good = expenseBody(g.id, g.m.Dee!, [g.m.Dee!, g.m.Eli!], 10000n);
    const code = async (over: object) => { const r = await d.put(`/v1/expenses/${good.id}`, { ...good, ...over }); return [r.status, r.body.error?.code]; };
    expect(await code({ shares: [{ ...good.shares[0], amountMinor: '4000' }, { ...good.shares[1], amountMinor: '6000' }] })).toEqual([422, 'shares_mismatch']);
    expect(await code({ payers: [{ memberId: g.m.Dee, amountMinor: '9999' }] })).toEqual([422, 'payers_mismatch']);
    expect(await code({ splitType: 'percent', shares: good.shares.map((s) => ({ ...s, inputValue: '3300' })) })).toEqual([422, 'percent_mismatch']);
    expect(await code({ amountMinor: 100 })).toEqual([400, 'invalid']);
    expect(await code({ amountMinor: '10.5' })).toEqual([400, 'invalid']);
    expect(await code({ rate: '2' })).toEqual([422, 'bad_rate']);
    expect(await code({ currency: 'XXX' })).toEqual([400, 'invalid']);
  });

  it('saves an itemized bill and several payers', async () => {
    const f = await ctx.signUp('Fay');
    const g = await makeGroup(ctx, [f], ['Gus', 'Hal']);
    const [A, B, C] = [g.m.Fay!, g.m.Gus!, g.m.Hal!].sort() as [string, string, string];
    const id = '01900000-0000-7000-8000-000100000000';
    const item = (name: string, kind: string, amountMinor: string, who: string[] = []) => ({ id: uuidv7(), name, kind, amountMinor, members: who.map((memberId) => ({ memberId, weight: '1' })) });
    const body = {
      ...expenseBody(g.id, A, [A], 123100n, { id }), splitType: 'itemized', payers: [{ memberId: A, amountMinor: '100000' }, { memberId: B, amountMinor: '23100' }],
      items: [item('Fish', 'item', '90000', [A, B]), item('Rice', 'item', '30100', [B, C]), item('Tax', 'tax', '10000'), item('Tip', 'tip', '5000'), item('Discount', 'discount', '12000')],
      shares: [[A, '46124'], [B, '61550'], [C, '15426']].map(([memberId, amountMinor]) => ({ memberId, amountMinor, inputValue: null })),
    };
    const saved = await f.put(`/v1/expenses/${id}`, body);
    expect(saved.status).toBe(200);
    expect(saved.body.items.map((i: Json) => i.name)).toEqual(['Fish', 'Rice', 'Tax', 'Tip', 'Discount']);
    expect(saved.body.shares.every((s: Json) => s.inputValue === null)).toBe(true);
    const again = await f.put(`/v1/expenses/${id}`, edit(saved.body, { description: 'Beach dinner' }));
    expect([again.status, again.body.items.length]).toEqual([200, 5]);
  });

  it('deletes, restores from activity and records before and after', async () => {
    const i = await ctx.signUp('Ivy');
    const g = await makeGroup(ctx, [i], ['Jon']);
    const body = expenseBody(g.id, g.m.Ivy!, [g.m.Ivy!, g.m.Jon!], 5000n);
    const saved = (await i.put(`/v1/expenses/${body.id}`, body)).body;
    await i.put(`/v1/expenses/${body.id}`, edit(saved, { description: 'Better dinner' }));
    const gone = await i.del(`/v1/expenses/${body.id}?version=2`);
    expect(gone.body.deletedAt).toBeTruthy();
    expect((await i.del(`/v1/expenses/${body.id}`)).status).toBe(200); // twice is harmless
    expect((await i.get(`/v1/groups/${g.id}`)).body.balances).toEqual([]);
    expect((await i.put(`/v1/expenses/${body.id}`, edit(gone.body, { description: 'x' }))).body.error.code).toBe('deleted');
    const feed = (await i.get('/v1/activity')).body.activity;
    expect(feed.map((a: Json) => a.action)).toEqual(['deleted', 'updated', 'created', 'created']);
    expect([feed[0].canRestore, feed[1].before.description, feed[1].after.description]).toEqual([true, 'Dinner', 'Better dinner']);
    expect((await i.post(`/v1/expenses/${body.id}/restore`)).body.deletedAt).toBeNull();
    expect(balance((await i.get(`/v1/groups/${g.id}`)).body, g.m.Ivy!)).toBe('2500');
    expect((await i.get('/v1/activity')).body.activity[1].canRestore).toBe(false);
  });
});

describe('groups', () => {
  it('blocks leaving with a debt, then allows it after settling', async () => {
    const [k, l] = [await ctx.signUp('Kim'), await ctx.signUp('Lee')];
    const g = await makeGroup(ctx, [k, l], ['Max']);
    const body = expenseBody(g.id, g.m.Kim!, [g.m.Kim!, g.m.Lee!], 5000n);
    await k.put(`/v1/expenses/${body.id}`, body);
    expect((await l.post(`/v1/groups/${g.id}/leave`)).body.error.code).toBe('has_debts');
    const pay = expenseBody(g.id, g.m.Lee!, [g.m.Kim!], 2500n, { kind: 'transfer', splitType: 'exact', inputs: [2500n], description: 'Payment' });
    expect((await l.post('/v1/transfers', [pay])).status).toBe(200);
    expect((await l.post('/v1/transfers', [pay])).status).toBe(200);
    expect((await k.get(`/v1/groups/${g.id}`)).body.balances).toEqual([]);
    // The owner leaves, so the group passes to the other account.
    expect((await k.post(`/v1/groups/${g.id}/leave`)).status).toBe(200);
    expect((await k.get(`/v1/groups/${g.id}`)).status).toBe(404);
    expect((await l.get(`/v1/groups/${g.id}`)).body.myRole).toBe('owner');
  });

  it('keeps currencies apart until the group is converted with real rates', async () => {
    const n = await ctx.signUp('Nia');
    const g = await makeGroup(ctx, [n], ['Oz']);
    const [N, O] = [g.m.Nia!, g.m.Oz!];
    for (const [amount, currency] of [[10000n, 'INR'], [1234n, 'USD'], [100n, 'JPY']] as const) {
      const b = expenseBody(g.id, N, [O], amount, { currency });
      expect((await n.put(`/v1/expenses/${b.id}`, b)).status).toBe(200);
    }
    let group = (await n.get(`/v1/groups/${g.id}`)).body;
    expect(['INR', 'USD', 'JPY'].map((c) => balance(group, N, c))).toEqual(['10000', '1234', '100']);
    const preview = (await n.get(`/v1/groups/${g.id}/convert-preview?currency=INR`)).body;
    expect(preview.rows.map((r: Json) => [r.currency, r.rate])).toEqual([['JPY', null], ['USD', '83.125']]);
    const usd = { rate: '83.125', date: '2026-12-29', source: 'test' };
    const missing = await n.post(`/v1/groups/${g.id}/convert`, { currency: 'INR', rates: { USD: usd }, baseVersion: group.version });
    expect([missing.status, missing.body.error.code]).toEqual([422, 'missing_rate']);
    group = (await n.post(`/v1/groups/${g.id}/convert`, { currency: 'INR', rates: { USD: usd, JPY: { rate: '0.5751', date: '2026-12-29', source: 'you' } }, baseVersion: group.version })).body;
    expect(group.balances).toHaveLength(2);
    expect(balance(group, N)).toBe(String(10000 + 102576 + 5751));
    const list = (await n.get(`/v1/groups/${g.id}/expenses`)).body.expenses;
    expect(list.map((e: Json) => e.rate).sort()).toEqual(['0.5751', '83.125', null].sort());
    expect((await n.put(`/v1/groups/${g.id}`, groupBody({ currency: 'USD', baseVersion: group.version }))).body.error.code).toBe('rates_in_use');
    group = (await n.post(`/v1/groups/${g.id}/convert`, { keepSeparate: true, baseVersion: group.version })).body;
    expect(balance(group, N, 'USD')).toBe('1234');
  });

  it('changes suggested payments when debts are simplified', async () => {
    const p = await ctx.signUp('Pia');
    const g = await makeGroup(ctx, [p], ['Q', 'R']);
    for (const [from, to] of [['Pia', 'Q'], ['Q', 'R']] as const) {
      const b = expenseBody(g.id, g.m[from]!, [g.m[to]!], 1000n);
      await p.put(`/v1/expenses/${b.id}`, b);
    }
    const before = (await p.get(`/v1/groups/${g.id}`)).body;
    expect(before.debts).toHaveLength(2);
    const after = (await p.put(`/v1/groups/${g.id}`, groupBody({ simplifyDebts: true, baseVersion: before.version }))).body;
    expect(after.debts).toEqual([{ from: g.m.R, to: g.m.Pia, currency: 'INR', amountMinor: '1000' }]);
  });
});

it('searches by text, person, category, date and amount in any currency', async () => {
  const s = await ctx.signUp('Sue');
  const g = await makeGroup(ctx, [s], ['Tom']);
  const cat = '00000000-0000-7000-8000-000000000020';
  const add = async (description: string, amount: bigint, over: object = {}, who = 'Tom') => { const b = expenseBody(g.id, g.m.Sue!, [g.m[who]!], amount, { description, ...over }); expect((await s.put(`/v1/expenses/${b.id}`, b)).status).toBe(200); };
  await add('Airport taxi', 50000n, { categoryId: cat, occurredOn: '2026-11-02' });
  await add('100% juice', 9900n);
  await add('Ramen', 1500n, { currency: 'JPY' }, 'Sue');
  const find = async (q: string) => (await s.get(`/v1/search?${q}`)).body.expenses.map((e: Json) => e.description);
  expect(await find('q=TAXI')).toEqual(['Airport taxi']);
  expect(await find('q=100%25')).toEqual(['100% juice']);
  expect(await find('q=%25')).toEqual(['100% juice']);
  expect(await find(`categoryId=${cat}`)).toEqual(['Airport taxi']);
  expect(await find('from=2026-11-01&to=2026-11-30')).toEqual(['Airport taxi']);
  expect(await find('min=1000')).toEqual(['Ramen']);
  expect((await find('min=99&max=500')).sort()).toEqual(['100% juice', 'Airport taxi']);
  expect(await find(`memberIds=${g.m.Tom}`)).toHaveLength(2);
});

it('exports a safe CSV and adds up totals', async () => {
  const u = await ctx.signUp('Uri');
  const g = await makeGroup(ctx, [u], ['=cmd()']);
  const b = expenseBody(g.id, g.m.Uri!, [g.m.Uri!, g.m['=cmd()']!], 10001n, { description: '=HYPERLINK("http://x")', notes: '-1+1' });
  await u.put(`/v1/expenses/${b.id}`, b);
  const file = (await u.get(`/v1/groups/${g.id}/export`)).body;
  expect(file.name).toBe('goa-trip.csv');
  for (const cell of file.data.replace(/\ufeff/, '').split(/\r\n|,/)) expect(cell).not.toMatch(/^"?[=+@]/);
  expect(file.data).toContain("'-1+1");
  expect(file.data).toContain('100.01');
  const friend = (await u.get(`/v1/people/m_${g.m['=cmd()']}/export`)).body;
  expect(friend.data).toMatch(/50\.0[01],INR/);
  const [t] = (await u.get(`/v1/groups/${g.id}/totals`)).body;
  expect([t.groupMinor, t.paidMinor, t.count, t.months.length]).toEqual(['10001', '10001', 1, 1]);
});
