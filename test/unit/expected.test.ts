import { describe, expect, it } from 'vitest';
import {
  computeShares, convertMinor, countedExpense, divideRates, formatMoney, leftToAssign, looksLikeEqualPercent, MoneyError,
  pairDebts, parseAmount, simplifyDebts, toDecimalString, type SplitItem, type SplitType,
} from '@app/money';

const S = (n: number) => `01900000-0000-7000-8000-0000${n.toString(16).padStart(8, '0')}`;
const people = (...v: (bigint | null)[]) => v.map((inputValue, i) => ({ memberId: 'abc'[i]!, inputValue }));
const split = (totalMinor: bigint, splitType: SplitType, seed: number, inputs = people(1n, 1n, 1n), items?: SplitItem[]) => {
  const m = computeShares({ totalMinor, splitType, seed: S(seed), people: inputs, ...(items ? { items } : {}) });
  return ['a', 'b', 'c'].map((id) => m.get(id)!);
};

describe('expected results from the contract', () => {
  it.each([
    ['100.00 INR equal S0', 10000n, 0, [3334n, 3333n, 3333n]],
    ['100.00 INR equal S1', 10000n, 1, [3333n, 3334n, 3333n]],
    ['100.00 INR equal S2', 10000n, 2, [3333n, 3333n, 3334n]],
    ['100 JPY equal S0', 100n, 0, [34n, 33n, 33n]],
    ['10.000 KWD equal S1', 10000n, 1, [3333n, 3334n, 3333n]],
    ['0.02 INR equal S2', 2n, 2, [1n, 0n, 1n]],
  ] as const)('%s', (_n, total, seed, want) => expect(split(total, 'equal', seed)).toEqual(want));

  it('1000.00 INR shares 1:2:4', () =>
    expect(split(100000n, 'shares', 0, people(1000n, 2000n, 4000n))).toEqual([14286n, 28571n, 57143n]));
  it('10.00 GBP percent 20/30/50', () =>
    expect(split(1000n, 'percent', 0, people(2000n, 3000n, 5000n))).toEqual([200n, 300n, 500n]));
  it('10.00 GBP adjustment b +1.00', () =>
    expect(split(1000n, 'adjustment', 0, people(0n, 100n, 0n))).toEqual([300n, 400n, 300n]));

  const who = (...ids: string[]) => ids.map((memberId) => ({ memberId, weight: 1n }));
  const bill: SplitItem[] = [
    { kind: 'item', amountMinor: 90000n, members: who('a', 'b') },
    { kind: 'item', amountMinor: 30100n, members: who('b', 'c') },
    { kind: 'tax', amountMinor: 10000n, members: [] },
    { kind: 'tip', amountMinor: 5000n, members: [] },
    { kind: 'discount', amountMinor: 12000n, members: [] },
  ];
  it('itemized', () => expect(split(123100n, 'itemized', 0, people(null, null, null), bill)).toEqual([46124n, 61550n, 15426n]));

  it('100 JPY equal S0 converted to INR at 0.5751', () => {
    const [a, b, c] = split(100n, 'equal', 0);
    const e = countedExpense({
      id: S(0), kind: 'expense', amountMinor: 100n, currency: 'JPY', rate: '0.5751',
      payers: [{ memberId: 'a', amountMinor: 100n }],
      shares: [{ memberId: 'a', amountMinor: a! }, { memberId: 'b', amountMinor: b! }, { memberId: 'c', amountMinor: c! }],
    }, 'INR');
    expect(e.amountMinor).toBe(5751n);
    expect([...e.shares.values()]).toEqual([1955n, 1898n, 1898n]);
    expect(e.payers.get('a')).toBe(5751n);
  });

  it('conversions', () => {
    expect(convertMinor(1234n, 'USD', 'INR', '83.125')).toBe(102576n);
    expect(convertMinor(100000n, 'INR', 'JPY', '1.739')).toBe(1739n);
  });

  it('simplified debts', () => {
    const run = (b: Record<string, bigint>) => simplifyDebts(new Map(Object.entries(b))).map((d) => `${d.from}>${d.to} ${d.amountMinor}`);
    expect(run({ a: 7000n, b: -3000n, c: -5000n, d: 1000n })).toEqual(['c>a 5000', 'b>a 2000', 'b>d 1000']);
    expect(run({ a: -600n, b: -400n, c: 500n, d: 300n, e: 200n })).toEqual(['a>c 500', 'b>d 300', 'a>e 100', 'b>e 100']);
  });
});

describe('rejections', () => {
  const code = (f: () => unknown) => {
    try { f(); } catch (e) { return (e as MoneyError).code; }
    return 'no error';
  };
  it('never assumes a rate', () => {
    expect(code(() => convertMinor(100n, 'USD', 'INR', null))).toBe('missing_rate');
    expect(code(() => convertMinor(100n, 'USD', 'INR', '0'))).toBe('bad_rate');
    expect(code(() => convertMinor(100n, 'USD', 'INR', '0.000'))).toBe('bad_rate');
  });
  it('rejects splits that do not add up', () => {
    expect(code(() => split(1000n, 'exact', 0, people(500n, 500n, 100n)))).toBe('exact_mismatch');
    expect(code(() => split(1000n, 'percent', 0, people(3300n, 3300n, 3300n)))).toBe('percent_mismatch');
    expect(code(() => split(1000n, 'adjustment', 0, people(600n, 600n, 0n)))).toBe('adjustment_too_big');
    expect(code(() => split(1000n, 'adjustment', 0, people(-900n, 0n, 0n)))).toBe('negative_share');
    expect(code(() => split(1000n, 'shares', 0, people(0n, 0n, 0n)))).toBe('bad_weights');
    expect(code(() => split(0n, 'equal', 0))).toBe('bad_amount');
  });
  it('spots 33/33/33 and reports what is left', () => {
    expect(looksLikeEqualPercent(people(3300n, 3300n, 3300n))).toBe(true);
    expect(looksLikeEqualPercent(people(2000n, 3000n, 4000n))).toBe(false);
    expect(leftToAssign({ totalMinor: 1000n, splitType: 'exact', people: people(500n, 600n) })).toBe(-100n);
  });
});

describe('text', () => {
  it('parses by currency', () => {
    expect(parseAmount('1,234.5', 'INR')).toBe(123450n);
    expect(parseAmount('.5', 'KWD')).toBe(500n);
    expect(() => parseAmount('1.5', 'JPY')).toThrow('no decimal');
    expect(() => parseAmount('1.234', 'INR')).toThrow('2 decimal');
    expect(() => parseAmount('abc', 'INR')).toThrow();
    expect(() => parseAmount('.', 'INR')).toThrow();
  });
  it('formats exactly', () => {
    expect(formatMoney(12345678900n, 'INR')).toBe('₹12,34,56,789');
    expect(formatMoney(-123456n, 'USD')).toBe('−$1,234.56');
    expect(formatMoney(1234n, 'JPY')).toBe('¥1,234');
    expect(toDecimalString(5n, 'KWD')).toBe('0.005');
  });
  it('divides rates without floats', () => {
    expect(divideRates('83.125', '1')).toBe('83.125');
    expect(divideRates('1', '4')).toBe('0.25');
    expect(divideRates('1', '83000')).toBe('0.000012048193');
    expect(divideRates('1', '3')).toBe('0.33333333');
  });
});

it('nets each pair when debts are not simplified', () => {
  const e = (id: number, payer: string, sharer: string, amount: bigint) => countedExpense({
    id: S(id), kind: 'expense', amountMinor: amount, currency: 'INR', rate: null,
    payers: [{ memberId: payer, amountMinor: amount }], shares: [{ memberId: sharer, amountMinor: amount }],
  }, 'INR');
  expect(pairDebts([e(1, 'a', 'b', 500n), e(2, 'b', 'a', 200n), e(3, 'b', 'c', 300n)])).toEqual([
    { currency: 'INR', from: 'b', to: 'a', amountMinor: 300n },
    { currency: 'INR', from: 'c', to: 'b', amountMinor: 300n },
  ]);
});
