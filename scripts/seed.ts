import { guessCategory, uuidv7, type GroupWire } from '@app/contract';
import { computeShares, itemsTotal, parseAmount, type SplitItem, type SplitType } from '@app/money';

// Loads example data through the real API, so it obeys the same rules as anything typed into the app.
export const PASSWORD = 'demo-password';
export interface Caller { name: string; email: string; token: string; call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> }
export const dayAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);

export function client(api: string, origin = process.env.WEB_URL ?? 'http://localhost:8083') {
  const as = (name: string, email: string, token: string): Caller => ({
    name, email, token,
    async call<T>(method: string, path: string, body?: unknown) {
      const res = await fetch(`${api}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) }) });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
      return (text ? JSON.parse(text) : null) as T;
    },
  });
  return async (name: string, email: string): Promise<{ who: Caller; isNew: boolean }> => {
    const auth = (path: string, body: object) => fetch(`${api}/v1/auth/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
    const made = await auth('sign-up', { name, email, password: PASSWORD });
    const res = made.ok ? made : await auth('sign-in', { email, password: PASSWORD });
    const body = await res.text();
    if (!res.ok) throw new Error(`Could not sign in as ${email}: ${body}`);
    const token = (JSON.parse(body) as { accessToken: string }).accessToken;
    return { who: as(name, email, token), isNew: made.ok };
  };
}

interface Spend {
  what: string; amount: string; by: string | Record<string, string>; on: string; currency?: string; split?: SplitType; people?: Record<string, bigint> | string[]; items?: (Omit<SplitItem, 'members' | 'amountMinor'> & { name: string; amount: string; who?: string[] })[]; notes?: string;
}
export async function makeGroup(owner: Caller, fields: { name: string; type: string; currency: string; color: string; simplifyDebts?: boolean }, others: { who?: Caller; name: string }[]) {
  const id = uuidv7();
  const m: Record<string, string> = Object.fromEntries([owner.name, ...others.map((o) => o.name)].map((n, i) => [n, uuidv7(Date.now() + i)]));
  await owner.call('PUT', `/v1/groups/${id}`, { simplifyDebts: false, archived: false, defaultSplit: null, baseVersion: null, ...fields, myMemberId: m[owner.name], members: others.map((o) => ({ id: m[o.name], name: o.name, friendId: null })) });
  for (const o of others) {
    if (!o.who) continue;
    const { url } = await owner.call<{ url: string }>('POST', `/v1/groups/${id}/invites`, { memberId: m[o.name] });
    await o.who.call('POST', `/v1/invites/token/${url.split('/').at(-1)}/accept`, { memberId: m[o.name] });
  }
  return { id, m, ...spender(owner, id, m, fields.currency) };
}
export function spender(as: Caller, groupId: string, m: Record<string, string>, main: string) {
  return {
    async spend(s: Spend, who = as): Promise<string> {
      const id = uuidv7();
      const currency = s.currency ?? main;
      const split = s.split ?? 'equal';
      const items = (s.items ?? []).map((i) => ({ id: uuidv7(), name: i.name, kind: i.kind, amountMinor: parseAmount(i.amount, currency), members: (i.who ?? []).map((n) => ({ memberId: m[n]!, weight: 1n })) }));
      const total = items.length ? itemsTotal(items) : parseAmount(s.amount, currency);
      const names = Array.isArray(s.people) ? s.people : s.people ? Object.keys(s.people) : Object.keys(m);
      const people = split === 'itemized' ? [...new Set(items.flatMap((i) => i.members.map((x) => x.memberId)))].map((memberId) => ({ memberId, inputValue: null }))
        : names.map((n) => ({ memberId: m[n]!, inputValue: s.people && !Array.isArray(s.people) ? s.people[n]! : 1n }));
      const shares = computeShares({ totalMinor: total, splitType: split, seed: id, people, items });
      const payers = typeof s.by === 'string' ? [{ memberId: m[s.by]!, amountMinor: total }] : Object.entries(s.by).map(([n, a]) => ({ memberId: m[n]!, amountMinor: parseAmount(a, currency) }));
      await who.call('PUT', `/v1/expenses/${id}`, {
        id, groupId, kind: 'expense', description: s.what, categoryId: guessCategory(s.what), amountMinor: total, currency, rate: null, rateDate: null, rateSource: null, splitType: split, occurredOn: s.on, notes: s.notes ?? null,
        payers, items, shares: [...shares].map(([memberId, amountMinor]) => ({ memberId, amountMinor, inputValue: people.find((p) => p.memberId === memberId)?.inputValue ?? null })), baseVersion: null,
      });
      return id;
    },
    async pay(from: string, to: string, amount: string, on: string, currency = main) {
      const id = uuidv7();
      const amountMinor = parseAmount(amount, currency);
      await as.call('POST', '/v1/transfers', [{ id, groupId, kind: 'transfer', description: 'Payment', categoryId: null, amountMinor, currency, rate: null, rateDate: null, rateSource: null, splitType: 'exact', occurredOn: on, notes: null, payers: [{ memberId: m[from]!, amountMinor }], shares: [{ memberId: m[to]!, amountMinor, inputValue: amountMinor }], items: [], baseVersion: null }]);
      return id;
    },
  };
}

export async function seed(api: string, origin?: string): Promise<boolean> {
  const enter = client(api, origin);
  const { who: asha, isNew } = await enter('Asha Rao', 'asha@example.com');
  if (!isNew && (await asha.call<{ groups: GroupWire[] }>('GET', '/v1/overview')).groups.length) return false;
  const { who: ben } = await enter('Ben Thomas', 'ben@example.com');
  const { who: chitra } = await enter('Chitra Nair', 'chitra@example.com');
  for (const [p, upiId] of [[asha, 'asha.demo@example'], [ben, 'ben.demo@example']] as const) await p.call('PUT', '/v1/me', { name: p.name, defaultCurrency: 'INR', locale: 'en-IN', timezone: 'Asia/Kolkata', upiId });

  const [A, B, C, D] = ['Asha Rao', 'Ben Thomas', 'Chitra Nair', 'Dev'];
  const goa = await makeGroup(asha, { name: 'Goa trip', type: 'trip', currency: 'INR', color: '#0F766E' }, [{ who: ben, name: B }, { who: chitra, name: C }, { name: D }]);
  await goa.spend({ what: 'Flights to Goa', amount: '18640', by: A, on: dayAgo(40) });
  const villa = await goa.spend({ what: 'Villa for three nights', amount: '27000', by: { [A]: '15000', [B]: '12000' }, on: dayAgo(38), split: 'shares', people: { [A]: 1000n, [B]: 1000n, [C]: 1000n, [D]: 1500n }, notes: 'Dev has the big room.' });
  await goa.spend({ what: 'Dinner at the beach shack', amount: '', by: C, on: dayAgo(37), split: 'itemized', items: [
    { name: 'Fish thali', kind: 'item', amount: '900', who: [A, B] }, { name: 'Prawn curry', kind: 'item', amount: '640', who: [C] }, { name: 'Veg biryani', kind: 'item', amount: '380', who: [D] },
    { name: 'Tax', kind: 'tax', amount: '96' }, { name: 'Tip', kind: 'tip', amount: '150' }] });
  await goa.spend({ what: 'Scooter rental', amount: '2400', by: B, on: dayAgo(37), people: [A, B] }, ben);
  await goa.spend({ what: 'Museum tickets', amount: '48', currency: 'USD', by: A, on: dayAgo(36) });
  await goa.spend({ what: 'Taxi to the airport', amount: '1350', by: D!, on: dayAgo(35), split: 'adjustment', people: { [A]: 0n, [B]: 0n, [C]: 15000n, [D]: 0n } });
  await goa.pay(B, A, '5000', dayAgo(30));
  await ben.call('PUT', `/v1/comments/${uuidv7()}`, { expenseId: villa, body: 'Did this include the cleaning fee?' });
  await asha.call('PUT', `/v1/comments/${uuidv7()}`, { expenseId: villa, body: 'Yes, it was part of the total.' });
  await asha.call('PUT', `/v1/notes/${uuidv7()}`, { groupId: goa.id, title: 'Packing list', body: 'Sunscreen\nChargers\nBeach towels\nID cards for the scooters', baseVersion: null });

  const flat = await makeGroup(asha, { name: 'Flat 402', type: 'home', currency: 'INR', color: '#B45309', simplifyDebts: true }, [{ who: ben, name: B }, { name: 'Farah' }]);
  for (const month of [92, 61, 31]) {
    await flat.spend({ what: 'Electricity bill', amount: { 92: '2140', 61: '2480', 31: '1975.50' }[month]!, by: 'Farah', on: dayAgo(month - 3) });
    await flat.spend({ what: 'Groceries', amount: { 92: '3260', 61: '4105.75', 31: '3890' }[month]!, by: A, on: dayAgo(month - 9) });
    await flat.spend({ what: 'Wi-Fi', amount: '999', by: B, on: dayAgo(month - 12) }, ben);
  }
  await flat.spend({ what: 'Water tanker', amount: '1200', by: A, on: dayAgo(4), split: 'percent', people: { [A]: 4000n, [B]: 3500n, Farah: 2500n } });
  await flat.pay('Farah', A, '1500', dayAgo(2));
  const rent = { kind: 'expense', description: 'Rent', categoryId: guessCategory('rent'), amountMinor: 3600000n, currency: 'INR', rate: null, rateDate: null, rateSource: null, splitType: 'equal', notes: null, payers: [{ memberId: flat.m[A], amountMinor: 3600000n }], shares: Object.values(flat.m).map((memberId) => ({ memberId, inputValue: 1n, amountMinor: 1200000n })), items: [] };
  const now = new Date();
  await asha.call('PUT', `/v1/recurring/${uuidv7()}`, { groupId: flat.id, frequency: 'monthly', interval: 1, startOn: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10), timezone: 'Asia/Kolkata', active: true, template: rent, baseVersion: null });

  const [friendId, directGroupId] = [uuidv7(), uuidv7()];
  await asha.call('PUT', `/v1/friends/${friendId}`, { name: 'Esha', email: null, phone: null, upiId: null, baseVersion: null, directGroupId, currency: 'INR' });
  const esha = (await asha.call<{ groups: GroupWire[] }>('GET', '/v1/overview')).groups.find((g) => g.id === directGroupId)!;
  const pair = Object.fromEntries(esha.members.map((x) => [x.name, x.id]));
  const two = spender(asha, directGroupId, pair, 'INR');
  await two.spend({ what: 'Cinema tickets', amount: '760', by: 'Esha', on: dayAgo(8) });
  await two.spend({ what: 'Coffee', amount: '340', by: A, on: dayAgo(3) });
  return true;
}
