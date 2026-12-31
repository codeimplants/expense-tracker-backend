import { applyChange, uuidv7, zExpense, zGroup, type Expense, type Group } from '@app/contract';
import { computeLedger, type CurrencyDebt } from '@app/money';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { loadExpenses } from '../../src/services/expenses';
import { countArrived } from '../../src/services/jobs';
import { findWrongTotals } from '../../src/services/totals';
import { edit, expenseBody, groupBody, makeGroup, setup, type Json } from './helpers';

const ctx = setup('totals');
const everything = async (groupId: string) => loadExpenses(ctx.db, sql`expenses.group_id = ${groupId}`);
const plain = (g: { balances: { memberId: string; currency: string; amountMinor: bigint | string }[]; debts: CurrencyDebt[] | Json[] }) => ({
  balances: g.balances.map((b) => `${b.currency} ${b.memberId} ${b.amountMinor}`).sort(),
  debts: g.debts.map((d) => `${d.currency} ${d.from} ${d.to} ${d.amountMinor}`).sort(),
});
/** What the balances should be, from every expense, with the full calculation. */
async function recomputed(g: Group) {
  const list = (await everything(g.id)).filter((e) => !e.deletedAt && e.counted);
  const { balances, debts } = computeLedger(list, g.currency, g.simplifyDebts);
  return plain({ balances: [...balances].flatMap(([currency, m]) => [...m].filter(([, v]) => v !== 0n).map(([memberId, amountMinor]) => ({ memberId, currency, amountMinor }))), debts });
}

describe('running totals', () => {
  it('always equal a full recount, on the server and in the app, through hundreds of random changes', async () => {
    let s = 7;
    const r = (n: number) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
    const a = await ctx.signUp('Ada');
    const g = await makeGroup(ctx, [a], ['Bo', 'Cy', 'Di']);
    const ids = Object.values(g.m);
    let group: Group = zGroup.parse((await a.get(`/v1/groups/${g.id}`)).body);
    const live = new Map<string, Json>();
    const build = (id?: string) => {
      const amount = BigInt(1 + r(500_000));
      const currency = (['INR', 'INR', 'USD', 'JPY'] as const)[r(4)]!;
      const kind = (['expense', 'expense', 'income', 'transfer'] as const)[r(4)]!;
      const payer = ids[r(4)]!;
      const others = ids.filter((m) => m !== payer);
      const sharers = kind === 'transfer' ? [others[r(3)]!] : ids.filter((_, i) => i === r(4) || r(2) === 1);
      const people = sharers.length ? sharers : [payer];
      const splitType = kind === 'transfer' ? 'exact' : (['equal', 'shares', 'adjustment'] as const)[r(3)]!;
      const inputs = splitType === 'exact' ? [amount] : splitType === 'shares' ? people.map(() => BigInt(1 + r(3000))) : splitType === 'adjustment' ? people.map(() => 0n) : people.map(() => 1n);
      return expenseBody(g.id, payer, people, amount, { ...(id ? { id } : {}), kind, currency, splitType, inputs, rate: currency === 'USD' && r(2) ? '83.125' : null, occurredOn: r(6) === 0 ? '2099-01-01' : '2026-12-01' });
    };
    for (let step = 0; step < 160; step++) {
      const known = [...live.values()];
      const old = known.length ? known[r(known.length)] : null;
      const act = old ? r(10) : 0;
      let before: Expense | null = null;
      let res;
      if (act < 5 || !old) { const b = build(); res = await a.put(`/v1/expenses/${b.id}`, b); } else {
        before = zExpense.parse(old);
        if (act < 8 && !old.deletedAt) res = await a.put(`/v1/expenses/${old.id}`, { ...build(old.id), baseVersion: old.version });
        else res = old.deletedAt ? await a.post(`/v1/expenses/${old.id}/restore`) : await a.del(`/v1/expenses/${old.id}`);
      }
      if (res.status !== 200) throw new Error(JSON.stringify(res.body));
      live.set(res.body.id, res.body);
      group = applyChange(group, before, zExpense.parse(res.body));
      if (step === 80) {
        const now = (await a.get(`/v1/groups/${g.id}`)).body;
        group = zGroup.parse((await a.put(`/v1/groups/${g.id}`, groupBody({ simplifyDebts: true, baseVersion: now.version }))).body);
      }
      if (step % 8 === 0) {
        const server = zGroup.parse((await a.get(`/v1/groups/${g.id}`)).body);
        expect(plain(server)).toEqual(await recomputed(server));
        expect(plain(group)).toEqual(plain(server));
        expect(server.expenseCount).toBe([...live.values()].filter((e) => !e.deletedAt).length);
      }
    }
    expect(await findWrongTotals(ctx.db, null)).toEqual([]);
    // The sums behind every balance and every pair end at zero before the first expense.
    for (const memberId of ids) for (const otherId of [undefined, ...ids.filter((x) => x !== memberId)]) for (const currency of ['INR', 'USD', 'JPY']) {
      let next: string | null = '';
      let expected: bigint | null = null;
      while (next !== null) {
        const page: Json = (await a.get(`/v1/groups/${g.id}/explain?memberId=${memberId}&currency=${currency}&limit=30${otherId ? `&otherId=${otherId}` : ''}${next ? `&before=${encodeURIComponent(next)}` : ''}`)).body;
        for (const l of page.lines) {
          if (expected !== null && BigInt(l.runningMinor) !== expected) throw new Error('A line does not follow from the one after it.');
          expected = BigInt(l.runningMinor) - BigInt(l.effectMinor);
        }
        next = page.next;
      }
      expect(expected ?? 0n).toBe(0n);
    }
  }, 90_000);

  it('stay right when many people add to one group at once', async () => {
    const e = await ctx.signUp('Eve');
    const g = await makeGroup(ctx, [e], ['Flo']);
    const all = await Promise.all(Array.from({ length: 25 }, (_, i) => { const b = expenseBody(g.id, g.m.Eve!, [g.m.Flo!], BigInt(i + 1)); return e.put(`/v1/expenses/${b.id}`, b); }));
    expect(all.every((r) => r.status === 200)).toBe(true);
    const group = (await e.get(`/v1/groups/${g.id}`)).body;
    expect([group.debts[0].amountMinor, group.expenseCount]).toEqual(['325', 25]);
  });

  it('notices and names a group whose totals are wrong', async () => {
    const h = await ctx.signUp('Hugo');
    const g = await makeGroup(ctx, [h], ['Ida']);
    const b = expenseBody(g.id, g.m.Hugo!, [g.m.Ida!], 500n);
    await h.put(`/v1/expenses/${b.id}`, b);
    await ctx.db.execute(sql`update group_balances set amount_minor = amount_minor + 1 where member_id = ${g.m.Ida}`);
    expect(await findWrongTotals(ctx.db, null)).toEqual([g.id]);
    await ctx.db.execute(sql`update group_balances set amount_minor = amount_minor - 1 where member_id = ${g.m.Ida}`);
  });
});

it('waits for a future date in the group’s own time zone', async () => {
  const k = await ctx.signUp('Kit');
  const g = await makeGroup(ctx, [k], ['Lou'], { timezone: 'Pacific/Auckland' });
  const b = expenseBody(g.id, g.m.Kit!, [g.m.Lou!], 900n, { occurredOn: '2099-03-01' });
  expect((await k.put(`/v1/expenses/${b.id}`, b)).body.counted).toBe(false);
  const balances = async () => (await k.get(`/v1/groups/${g.id}`)).body.balances.length;
  expect([await balances(), (await k.get(`/v1/groups/${g.id}/totals`)).body]).toEqual([0, []]);
  expect(await countArrived(ctx, new Date('2099-02-28T10:00:00Z'))).not.toContain(g.id); // 11 pm on the 28th there
  expect(await countArrived(ctx, new Date('2099-02-28T11:30:00Z'))).toEqual([g.id]); // half past midnight on the 1st
  expect(await balances()).toBe(2);
  expect(await countArrived(ctx, new Date('2099-02-28T12:00:00Z'))).toEqual([]);
});

it('pages through a long history without missing or repeating anything', async () => {
  const m = await ctx.signUp('Mia');
  const g = await makeGroup(ctx, [m], ['Noa']);
  const rows = Array.from({ length: 130 }, (_, i) => expenseBody(g.id, g.m.Mia!, [g.m.Mia!, g.m.Noa!], 100n, { importKey: `k${i}`, description: `Row ${i}`, occurredOn: i % 3 ? '2026-12-01' : '2026-12-02' }));
  await m.post(`/v1/groups/${g.id}/import`, { batchId: uuidv7(), expenses: rows });
  const walk = async (url: string, key: string) => {
    const seen: string[] = [];
    for (let next: string | null = ''; next !== null;) {
      const page: Json = (await m.get(`${url}${next ? `&before=${encodeURIComponent(next)}` : ''}`)).body;
      seen.push(...page[key].map((x: Json) => x.id ?? x.expenseId));
      next = page.next;
    }
    return seen;
  };
  const ids = await walk(`/v1/groups/${g.id}/expenses?limit=40`, 'expenses');
  expect([ids.length, new Set(ids).size]).toEqual([130, 130]);
  expect(await walk('/v1/search?q=Row', 'expenses')).toEqual(ids);
  const first = (await m.get('/v1/search?q=Row')).body;
  expect(first.totals).toEqual([{ currency: 'INR', amountMinor: '13000', count: 130 }]);
  expect(await walk(`/v1/groups/${g.id}/explain?memberId=${g.m.Noa}&otherId=${g.m.Mia}&currency=INR&limit=50`, 'lines')).toEqual(ids);
  const [top] = (await m.get(`/v1/groups/${g.id}/explain?memberId=${g.m.Noa}&currency=INR`)).body.lines;
  expect([top.runningMinor, top.effectMinor]).toEqual(['-6500', '-50']);
  for (let i = 0; i < 6; i++) { const b = expenseBody(g.id, g.m.Mia!, [g.m.Noa!], 5n); await m.put(`/v1/expenses/${b.id}`, b); }
  expect(new Set(await walk('/v1/activity?limit=3', 'activity')).size).toBe(8);
});

it('shares tip and tax, counts money received, and keeps typed amounts', async () => {
  const o = await ctx.signUp('Oda');
  const g = await makeGroup(ctx, [o], ['Pip', 'Quy']);
  const [A, B, C] = [g.m.Oda!, g.m.Pip!, g.m.Quy!];
  const parts = [{ kind: 'tip', amountMinor: '300', mode: 'even' }, { kind: 'tax', amountMinor: '100', mode: 'proportional' }];
  const b = expenseBody(g.id, A, [A, B, C], 1400n, { splitType: 'exact', inputs: [500n, 300n, 200n], parts, entryMode: 'parts' });
  b.shares = b.shares.map((s: Json) => ({ ...s, locked: true }));
  const saved = (await o.put(`/v1/expenses/${b.id}`, b)).body;
  expect(saved.shares.map((s: Json) => [s.memberId, s.amountMinor, s.locked])).toEqual([[A, '650', true], [B, '430', true], [C, '320', true]].sort());
  expect([saved.entryMode, saved.parts]).toEqual(['parts', parts]);
  const back = expenseBody(g.id, A, [A, B, C], 300n, { kind: 'income', description: 'Deposit back' });
  await o.put(`/v1/expenses/${back.id}`, back);
  const group = (await o.get(`/v1/groups/${g.id}`)).body;
  expect(Object.fromEntries(group.balances.map((x: Json) => [x.memberId, x.amountMinor]))).toEqual({ [A]: '550', [B]: '-330', [C]: '-220' });
  const [t] = (await o.get(`/v1/groups/${g.id}/totals`)).body;
  expect([t.groupMinor, t.mineMinor, t.paidMinor]).toEqual(['1100', '550', '1100']);
  expect((await o.put(`/v1/expenses/${b.id}`, edit(saved, { parts: [{ kind: 'tip', amountMinor: '9999', mode: 'even' }] }))).body.error.code).toBe('parts_too_big');
});

it('adds up one person’s own spending over all groups, and who paid in each', async () => {
  const [r, s] = [await ctx.signUp('Rae'), await ctx.signUp('Sol')];
  const [g, h] = [await makeGroup(ctx, [r], ['Tam']), await makeGroup(ctx, [r], ['Uma'])];
  const other = await makeGroup(ctx, [s], ['Vic']);
  const day = new Date().toISOString().slice(0, 8) + '01';
  const put = async (p: typeof r, b: Json) => expect((await p.put(`/v1/expenses/${b.id}`, b)).status).toBe(200);
  await put(r, expenseBody(g.id, g.m.Rae!, [g.m.Rae!, g.m.Tam!], 1000n, { occurredOn: day }));
  await put(r, expenseBody(h.id, h.m.Uma!, [h.m.Rae!, h.m.Uma!], 600n, { occurredOn: day }));
  await put(r, expenseBody(h.id, h.m.Rae!, [h.m.Rae!, h.m.Uma!], 200n, { kind: 'income', occurredOn: day }));
  await put(r, expenseBody(g.id, g.m.Tam!, [g.m.Rae!], 700n, { kind: 'transfer', splitType: 'exact', inputs: [700n], occurredOn: day }));
  await put(r, expenseBody(g.id, g.m.Rae!, [g.m.Rae!], 5000n, { occurredOn: '2020-01-05' })); // longer ago than a year
  await put(s, expenseBody(other.id, other.m.Sol!, [other.m.Sol!], 9900n, { occurredOn: day }));
  const { body } = await r.get('/v1/me/spending');
  expect(body).toHaveLength(1);
  // Imported expenses can be years old, so everything is there.
  expect(body[0].days).toEqual([{ day: '2020-01-05', mineMinor: '5000', paidMinor: '5000', count: 1 }, { day, mineMinor: '700', paidMinor: '800', count: 3 }]);
  expect(body[0].categories.reduce((n: number, c: Json) => n + Number(c.mineMinor), 0)).toBe(5700);
  expect(body[0].groups).toEqual([{ month: '2020-01', groupId: g.id, mineMinor: '5000' }, { month: day.slice(0, 7), groupId: g.id, mineMinor: '500' }, { month: day.slice(0, 7), groupId: h.id, mineMinor: '200' }]);
  const [t] = (await r.get(`/v1/groups/${h.id}/totals`)).body;
  expect(t.members).toEqual([{ memberId: h.m.Uma, paidMinor: '600', shareMinor: '200' }, { memberId: h.m.Rae, paidMinor: '-200', shareMinor: '200' }]);
  expect(t.weekdays).toEqual([{ weekday: new Date(day).getUTCDay() || 7, groupMinor: '400', mineMinor: '200' }]);
  expect((await ctx.as('').get('/v1/me/spending')).status).toBe(401);
});
