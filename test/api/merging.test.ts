import { uuidv7 } from '@app/contract';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { recurringRules } from '../../src/db/schema';
import { runDueRules } from '../../src/services/recurring';
import { findWrongTotals } from '../../src/services/totals';
import { edit, expenseBody, groupBody, makeGroup, setRole, setup, type Json, type Person } from './helpers';

const ctx = setup('merging');
/** The owner is also in the group as "Old me", as after an import. */
async function start(names: [string, string]) {
  const [a, b] = [await ctx.signUp(names[0]), await ctx.signUp(names[1])];
  const g = await makeGroup(ctx, [a, b], ['Old me', 'Cat']);
  const [A, B, O, C] = [g.m[names[0]]!, g.m[names[1]]!, g.m['Old me']!, g.m.Cat!];
  const save = async (e: Json) => { const r = await a.put(`/v1/expenses/${e.id}`, e); expect([r.status, r.body.error]).toEqual([200, undefined]); return e.id as string; };
  return { a, b, g, A, B, O, C, save, url: `/v1/groups/${g.id}/members/${O}/take-over` };
}
const read = async (p: Person, id: string): Promise<Json> => (await p.get(`/v1/groups/${id}`)).body;
const balances = (g: Json) => Object.fromEntries(g.balances.map((b: Json) => [b.memberId, Number(b.amountMinor)]));
const linesOf = (e: Json) => ({ type: e.splitType, paid: Object.fromEntries(e.payers.map((p: Json) => [p.memberId, Number(p.amountMinor)])), shares: Object.fromEntries(e.shares.map((p: Json) => [p.memberId, Number(p.amountMinor)])) });

describe('“This is me”', () => {
  it('moves everything under the old name to you and adds the balances', async () => {
    const { a, b, g, A, B, O, C, save, url } = await start(['Amy', 'Bob']);
    const only = await save(expenseBody(g.id, O, [O, B, C], 1000n));
    const both = await save(expenseBody(g.id, A, [A, O, B, C], 1001n, { payers: [{ memberId: A, amountMinor: '600' }, { memberId: O, amountMinor: '401' }] }));
    const tip = await save(expenseBody(g.id, B, [A, O, B], 1000n, { parts: [{ kind: 'tip', amountMinor: '100', mode: 'even' }] }));
    const itemId = uuidv7();
    const items = [{ id: itemId, name: 'Pizza', kind: 'item', amountMinor: '900', members: [A, O, B].map((memberId) => ({ memberId, weight: '1' })) }];
    const bill = expenseBody(g.id, B, [A, O, B], 900n, { splitType: 'equal' });
    await save({ ...bill, splitType: 'itemized', items, shares: bill.shares.map((s) => ({ ...s, inputValue: null })) });
    const income = await save(expenseBody(g.id, O, [O, B], 300n, { kind: 'income' }));
    const self = await save(expenseBody(g.id, A, [O], 250n, { kind: 'transfer', splitType: 'exact', inputs: [250n] }));
    const paid = await save(expenseBody(g.id, O, [B], 70n, { kind: 'transfer', splitType: 'exact', inputs: [70n] }));
    const old = await save(expenseBody(g.id, O, [O, B], 80n));
    expect((await a.del(`/v1/expenses/${old}`)).status).toBe(200);

    const was = balances(await read(a, g.id));
    const r = await a.post(url);
    expect(r.status).toBe(200);
    const now = await read(b, g.id);
    expect(balances(now)).toEqual({ [A]: was[A]! + was[O]!, [B]: was[B], [C]: was[C] });
    expect(now.expenseCount).toBe(6);
    expect(now.members.find((m: Json) => m.id === O)).toMatchObject({ active: false, name: 'Old me' });
    const get = async (id: string) => (await a.get(`/v1/expenses/${id}`)).body;
    expect(linesOf(await get(only))).toMatchObject({ type: 'equal', paid: { [A]: 1000 } });
    const merged = await get(both);
    expect(linesOf(merged)).toMatchObject({ type: 'shares', paid: { [A]: 1001 } });
    expect(merged.shares).toHaveLength(3);
    expect(merged.shares.find((s: Json) => s.memberId === A).inputValue).toBe('2000');
    expect(Object.keys(linesOf(await get(tip)).shares)).toHaveLength(2);
    expect((await get(bill.id)).items[0].members).toEqual(expect.arrayContaining([{ memberId: A, weight: '2' }, { memberId: B, weight: '1' }]));
    expect(linesOf(await get(income)).paid).toEqual({ [A]: 300 });
    expect(linesOf(await get(paid)).paid).toEqual({ [A]: 70 });
    expect((await get(self)).deletedAt).not.toBeNull();
    expect(await findWrongTotals(ctx.db, null)).toEqual([]);

    // A deleted one comes back as yours, and what moved can still be edited.
    expect(linesOf((await a.post(`/v1/expenses/${old}/restore`)).body).paid).toEqual({ [A]: 80 });
    expect((await a.put(`/v1/expenses/${paid}`, edit(await get(paid), { notes: 'UPI' }))).status).toBe(200);
    expect(await findWrongTotals(ctx.db, null)).toEqual([]);

    const history = async () => (await a.get(`/v1/activity?groupId=${g.id}`)).body.activity.filter((x: Json) => x.action === 'merged').length;
    expect(await history()).toBe(1);
    expect((await a.post(url)).status).toBe(200);
    expect(await history()).toBe(1);
  });
  it('keeps every share when a tip for each person cannot be worked out again', async () => {
    const { a, g, A, B, O, save, url } = await start(['Ada', 'Ben']);
    const id = await save(expenseBody(g.id, B, [A, O, B], 1200n, { splitType: 'exact', inputs: [100n, 200n, 600n], parts: [{ kind: 'tip', amountMinor: '300', mode: 'even' }] }));
    const was = linesOf((await a.get(`/v1/expenses/${id}`)).body).shares;
    await a.post(url);
    const e = (await a.get(`/v1/expenses/${id}`)).body;
    expect(linesOf(e)).toMatchObject({ type: 'exact', shares: { [A]: was[A]! + was[O]!, [B]: was[B] } });
    expect(e.parts).toEqual([]);
    expect((await a.put(`/v1/expenses/${id}`, edit(e, { notes: 'x' }))).status).toBe(200);
  });
  it('is only for names that never joined, and for people who can write', async () => {
    const { a, b, g, A, B, O, url } = await start(['Abe', 'Bix']);
    const take = (p: Person, id: string) => p.post(`/v1/groups/${g.id}/members/${id}/take-over`);
    expect((await take(a, B)).body.error).toMatchObject({ code: 'has_account', message: 'Bix joined with their own account, so they cannot be you.' });
    expect((await take(a, A)).status).toBe(422);
    expect((await take(a, uuidv7())).status).toBe(404);
    const eve = await ctx.signUp('Eve');
    expect((await take(eve, O)).status).toBe(404);
    await setRole(ctx, B, 'read');
    expect((await b.post(url)).status).toBe(403);
    // Their name stays when the account goes, and it is still not yours.
    expect((await b.post('/v1/me/delete', { password: 'correct horse' })).status).toBe(200);
    expect((await read(a, g.id)).members.find((m: Json) => m.id === B).userId).toBeNull();
    expect((await take(a, B)).body.error.code).toBe('has_account');
  });
  it('also changes repeating expenses and the usual split', async () => {
    const { a, g, A, B, O, url } = await start(['Ari', 'Bly']);
    const rule = uuidv7();
    const { id: _i, groupId: _g, baseVersion: _b, occurredOn: _o, ...template } = expenseBody(g.id, O, [A, O, B], 100n);
    expect((await a.put(`/v1/recurring/${rule}`, { groupId: g.id, frequency: 'monthly', startOn: '2099-01-05', timezone: 'Asia/Kolkata', active: true, template, baseVersion: null })).status).toBe(200);
    const defaultSplit = { splitType: 'shares', people: [{ memberId: O, inputValue: '2000' }, { memberId: B, inputValue: '1000' }] };
    expect((await a.put(`/v1/groups/${g.id}`, groupBody({ defaultSplit, baseVersion: 1 }))).status).toBe(200);
    expect((await a.post(url)).body.defaultSplit.people[0]).toEqual({ memberId: A, inputValue: '2000' });
    await runDueRules(ctx.db, ctx.services.rates, new Date('2099-01-06T06:00:00Z'), rule);
    expect((await ctx.db.select().from(recurringRules).where(eq(recurringRules.id, rule)))[0]).toMatchObject({ createdCount: 1, pausedReason: null });
    const [made] = (await a.get(`/v1/groups/${g.id}/expenses`)).body.expenses;
    expect(linesOf(made).paid).toEqual({ [A]: 100 });
    expect(made.shares).toHaveLength(2);
  });
});
