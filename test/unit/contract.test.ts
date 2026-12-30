import { describe, expect, it } from 'vitest';
import { csvText } from '../../src/services/csv';
import { categoryById, describeChanges, guessCategory, nextOccurrence, occurrence, todayIn, toWire, upiLink, uuidv7, type Frequency } from '@app/contract';

const key = (d: string, m = {}) => { const id = guessCategory(d, m); return id && categoryById(id).key; };

describe('categories', () => {
  it('guesses from the description', () => {
    expect(key('Pizza dinner')).toBe('restaurant');
    expect(key('Taxi ride 2')).toBe('taxi');
    expect(key('Weekly GROCERIES!')).toBe('groceries');
    expect(key('Zzz')).toBeNull();
  });
  it('remembers a correction', () => {
    const memory = { 'pizza dinner': categoryById('00000000-0000-7000-8000-000000000052').id };
    expect(key('Pizza dinner', memory)).toBe('gifts');
    expect(key('Friday pizza dinner 3', memory)).toBe('gifts');
  });
});

const every = (startOn: string, frequency: Frequency, interval = 1, over: { untilOn?: string; maxCount?: number } = {}) => ({ startOn, frequency, interval, untilOn: null, maxCount: null, ...over });
describe('repeating dates', () => {
  it('ends after a number of times or on a date', () => {
    expect(occurrence(every('2027-01-01', 'daily', 3, { maxCount: 2 }), 1)).toBe('2027-01-04');
    expect(occurrence(every('2027-01-01', 'daily', 3, { maxCount: 2 }), 2)).toBeNull();
    expect(nextOccurrence(every('2027-01-01', 'weekly', 1, { untilOn: '2027-01-14' }), '2027-01-08')).toBeNull();
  });
  it('uses the last day of a short month, then goes back', () => {
    expect([0, 1, 2, 3].map((n) => occurrence(every('2027-01-31', 'monthly'), n))).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    expect(occurrence(every('2028-01-30', 'monthly'), 1)).toBe('2028-02-29');
    expect([1, 4].map((n) => occurrence(every('2028-02-29', 'yearly'), n))).toEqual(['2029-02-28', '2032-02-29']);
    expect(occurrence(every('2026-12-29', 'weekly', 2), 1)).toBe('2027-01-12');
    expect(nextOccurrence(every('2027-01-31', 'monthly'), '2027-02-28')).toBe('2027-03-31');
  });
  it('knows the local date', () => expect(todayIn('Asia/Kolkata', new Date('2026-12-29T20:00:00Z'))).toBe('2026-12-30'));
});

it('makes ordered version 7 IDs', () => {
  const ids = [1, 2, 3].map((n) => uuidv7(1_800_000_000_000 + n));
  expect([...ids].sort()).toEqual(ids);
  expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

it('makes CSV text safe', () => {
  for (const bad of ['=1+1', '+1', '-1', '@x', ' =x', '\t=x']) expect(csvText(bad).replace(/^"/, '').startsWith("'")).toBe(true);
  expect(csvText('a "b", c')).toBe('"a ""b"", c"');
});

it('describes an edit', () => {
  const base = { description: 'Lunch', amountMinor: '1000', currency: 'GBP', splitType: 'equal', occurredOn: '2026-12-01', categoryId: null, payers: [], shares: [] };
  expect(describeChanges(base, { ...base, amountMinor: '2000' }, String)).toEqual([{ label: 'Amount', before: '£10', after: '£20' }]);
});

it('builds a UPI link and wire values', () => {
  expect(upiLink({ upiId: 'asha@okbank', name: 'Asha R', amountMinor: 12345n, note: 'Rent' })).toBe('upi://pay?pa=asha@okbank&pn=Asha%20R&am=123.45&cu=INR&tn=Rent');
  expect(toWire({ a: 1n, b: [{ c: 2n }], d: null })).toEqual({ a: '1', b: [{ c: '2' }], d: null });
});
