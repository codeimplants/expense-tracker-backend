import { expect, it } from 'vitest';
import {
  computeLedger, computeShares, simplifyDebts, type CurrencyDebt, type LedgerExpense, type SplitInput, type SplitItem, type SplitType,
} from '@app/money';

/** Small seeded generator, so a failure can be repeated. */
function rng(seed: number) {
  let s = seed >>> 0;
  return (max: number) => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    s ^= s >>> 13;
    return (s >>> 0) % max;
  };
}

function randomExpense(r: (n: number) => number, members: string[], n: number): LedgerExpense {
  const id = `01900000-0000-7000-8000-${n.toString(16).padStart(4, '0')}${r(0xffffffff).toString(16).padStart(8, '0')}`;
  const pick = () => { const x = members.filter(() => r(3) > 0); return x.length ? x : [members[r(members.length)]!]; };
  let amountMinor = BigInt(1 + r(r(4) === 0 ? 20 : 5_000_000));
  const chosen = pick();
  const splitType = (['equal', 'exact', 'percent', 'shares', 'adjustment', 'itemized'] as SplitType[])[r(6)]!;
  let people: SplitInput[] = chosen.map((memberId) => ({ memberId, inputValue: 1n }));
  let items: SplitItem[] = [];
  const cut = (total: bigint, parts: number) => {
    const out: bigint[] = [];
    let left = total;
    for (let i = 1; i < parts; i++) { const v = BigInt(r(Number(left) + 1)); out.push(v); left -= v; }
    return [...out, left];
  };
  if (splitType === 'exact') people = cut(amountMinor, chosen.length).map((inputValue, i) => ({ memberId: chosen[i]!, inputValue }));
  if (splitType === 'percent') people = cut(10000n, chosen.length).map((inputValue, i) => ({ memberId: chosen[i]!, inputValue }));
  if (splitType === 'shares') people = chosen.map((memberId, i) => ({ memberId, inputValue: BigInt(i === 0 ? 1 + r(4000) : r(4000)) }));
  if (splitType === 'adjustment') people = chosen.map((memberId, i) => ({ memberId, inputValue: i === 0 ? BigInt(r(Number(amountMinor))) : 0n }));
  if (splitType === 'itemized') {
    items = Array.from({ length: 1 + r(4) }, () => ({ kind: 'item' as const, amountMinor: BigInt(1 + r(90000)), members: pick().map((memberId) => ({ memberId, weight: BigInt(1 + r(3)) })) }));
    const sub = items.reduce((s, i) => s + i.amountMinor, 0n);
    items.push({ kind: 'tax', amountMinor: BigInt(r(9000)), members: [] }, { kind: 'tip', amountMinor: BigInt(r(9000)), members: [] },
      { kind: 'discount', amountMinor: sub / BigInt(2 + r(5)), members: [] });
    amountMinor = items.reduce((s, i) => s + (i.kind === 'discount' ? -i.amountMinor : i.amountMinor), 0n);
    people = [];
  }
  const shares = computeShares({ totalMinor: amountMinor, splitType, seed: id, people, items });
  expect([...shares.values()].reduce((s, v) => s + v, 0n)).toBe(amountMinor);
  const payers = pick();
  const paid = cut(amountMinor, payers.length);
  const currency = ['INR', 'JPY', 'KWD'][r(3)]!;
  return {
    id, kind: (['expense', 'expense', 'income', 'transfer'] as const)[r(4)]!, amountMinor, currency,
    rate: currency !== 'INR' && r(2) ? `${r(300)}.${1 + r(9999)}` : null,
    payers: payers.map((memberId, i) => ({ memberId, amountMinor: paid[i]! })),
    shares: [...shares].map(([memberId, v]) => ({ memberId, amountMinor: v })),
  };
}

it('holds for 10,000 random groups', () => {
  const r = rng(20261229);
  for (let g = 0; g < 10_000; g++) {
    const members = Array.from({ length: 2 + r(7) }, (_, i) => `m${i}`);
    const expenses = Array.from({ length: 1 + r(6) }, (_, i) => randomExpense(r, members, i));
    for (const simplify of [true, false]) {
      const { balances, debts } = computeLedger(expenses, 'INR', simplify);
      for (const [currency, b] of balances) {
        let zero = 0n;
        for (const v of b.values()) zero += v;
        if (zero !== 0n) throw new Error(`group ${g}: ${currency} is off by ${zero}`);
        const left = new Map(b);
        const mine = debts.filter((d: CurrencyDebt) => d.currency === currency);
        for (const d of mine) {
          if (d.amountMinor <= 0n) throw new Error(`group ${g}: empty debt`);
          left.set(d.from, (left.get(d.from) ?? 0n) + d.amountMinor);
          left.set(d.to, (left.get(d.to) ?? 0n) - d.amountMinor);
        }
        if ([...left.values()].some((v) => v !== 0n)) throw new Error(`group ${g}: debts do not clear ${currency}`);
        if (simplify && simplifyDebts(b).length > members.length - 1) throw new Error(`group ${g}: too many payments`);
      }
    }
  }
}, 60_000);
