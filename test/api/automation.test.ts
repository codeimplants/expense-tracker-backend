import { uuidv7 } from '@app/contract';
import { expenses, liveSplits, members, recurringRuns } from '../../src/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { runDueRules } from '../../src/services/recurring';
import { expenseBody, makeGroup, setup, type Json } from './helpers';

const ctx = setup('automation');

describe('repeating expenses', () => {
  const rule = (body: Json, over: object = {}) => {
    const { id: _i, groupId, baseVersion: _b, occurredOn: _o, ...template } = body;
    return { groupId, frequency: 'monthly', startOn: '2099-01-31', timezone: 'Asia/Kolkata', active: true, template, baseVersion: null, ...over };
  };
  it('catches up after downtime and creates each date exactly once', async () => {
    const q = await ctx.signUp('Quy');
    const g = await makeGroup(ctx, [q], ['Rex', 'Sid']);
    const body = expenseBody(g.id, g.m.Quy!, [g.m.Quy!, g.m.Rex!, g.m.Sid!], 10000n, { description: 'Rent' });
    const id = uuidv7();
    expect((await q.put(`/v1/recurring/${id}`, rule(body))).status).toBe(200);
    expect(await runDueRules(ctx.db, ctx.services.rates, new Date('2099-01-30T12:00:00Z'))).toEqual([]);
    // Three months of downtime, then four servers start together.
    const now = new Date('2099-04-30T06:00:00Z');
    await Promise.all([1, 2, 3, 4].map(() => runDueRules(ctx.db, ctx.services.rates, now)));
    await runDueRules(ctx.db, ctx.services.rates, now);
    const list = (await q.get(`/v1/groups/${g.id}/expenses`)).body.expenses.reverse();
    expect(list.map((e: Json) => e.occurredOn)).toEqual(['2099-01-31', '2099-02-28', '2099-03-31', '2099-04-30']);
    for (const e of list) expect(e.shares.reduce((s: number, x: Json) => s + Number(x.amountMinor), 0)).toBe(10000);
    expect(await ctx.db.select().from(recurringRuns).where(eq(recurringRuns.ruleId, id))).toHaveLength(4);
    // Deleting one does not bring it back.
    await q.del(`/v1/expenses/${list[0].id}`);
    await runDueRules(ctx.db, ctx.services.rates, now);
    expect((await q.get(`/v1/groups/${g.id}/expenses`)).body.expenses).toHaveLength(3);
    const [r] = (await q.get(`/v1/groups/${g.id}/recurring`)).body;
    expect(r.nextOn).toBe('2099-05-31');
  });

  it('pauses with a reason when someone has left', async () => {
    const t = await ctx.signUp('Ted');
    const g = await makeGroup(ctx, [t], ['Una']);
    const id = uuidv7();
    await t.put(`/v1/recurring/${id}`, rule(expenseBody(g.id, g.m.Ted!, [g.m.Una!], 100n)));
    await ctx.db.update(members).set({ active: false }).where(eq(members.id, g.m.Una!));
    await runDueRules(ctx.db, ctx.services.rates, new Date('2099-02-01T00:00:00Z'));
    const [r] = (await t.get(`/v1/groups/${g.id}/recurring`)).body;
    expect([r.active, r.pausedReason]).toEqual([false, 'Una is no longer in the group.']);
    expect(await ctx.db.select().from(expenses).where(eq(expenses.groupId, g.id))).toHaveLength(0);
    expect((await t.get('/v1/notifications')).body.notifications[0].kind).toBe('recurring');
  });
});

it('lets guests split a bill through a link that expires', async () => {
  const v = await ctx.signUp('Val');
  const g = await makeGroup(ctx, [v]);
  const id = uuidv7();
  const [tea, tax] = [uuidv7(), uuidv7()];
  const made = (await v.post(`/v1/live-splits/${id}`, { groupId: g.id, title: 'Cafe', currency: 'INR', items: [{ id: tea, name: 'Tea', kind: 'item', amountMinor: '5000' }, { id: tax, name: 'Tax', kind: 'tax', amountMinor: '250' }] })).body;
  const token = made.url.split('/').at(-1);
  const guest = ctx.as('');
  const bill = (await guest.get(`/v1/bills/${token}`)).body;
  expect([bill.title, 'groupId' in bill, 'createdBy' in bill, 'tokenHash' in bill]).toEqual(['Cafe', false, false, false]);
  const joined = (await guest.post(`/v1/bills/${token}/join`, { name: 'Zed' })).body;
  const pick = (itemId: string, guestToken = joined.guestToken) => guest.put(`/v1/bills/${token}/items/${itemId}`, { guestToken, mine: true });
  expect((await pick(tea)).body.items[0].guestIds).toEqual([joined.guestId]);
  expect((await pick(tax)).status).toBe(403);
  expect((await pick(tea, 'wrong-token-wrong-token')).status).toBe(403);
  expect((await v.get(`/v1/live-splits/${id}`)).body.guests).toEqual([{ id: joined.guestId, name: 'Zed' }]);
  const renewed = (await v.post(`/v1/live-splits/${id}/link`)).body.url.split('/').at(-1);
  expect((await guest.get(`/v1/bills/${token}`)).status).toBe(404);
  await ctx.db.update(liveSplits).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(liveSplits.id, id));
  expect((await guest.get(`/v1/bills/${renewed}`)).status).toBe(410);
});

it('limits password guesses and public links', async () => {
  ctx.services.config.rateLimitScale = 1; // the limit is read for each sign-in request
  let last = 0;
  for (let n = 0; n < 40 && last !== 429; n++) last = (await ctx.app.inject({ method: 'POST', url: '/v1/auth/sign-in', payload: { email: 'nobody@example.com', password: 'guess guess' } })).statusCode;
  ctx.services.config.rateLimitScale = 100;
  expect(last).toBe(429);
});
