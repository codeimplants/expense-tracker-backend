import { addDays, todayIn, uuidv7, zKhata, zKhataEntry } from '@app/contract';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { khataEntries, khatas, notifications } from '../../src/db/schema';
import { addKhataDues } from '../../src/services/khata';
import { tidy } from '../../src/services/jobs';
import { deleteAccount } from '../../src/services/account';
import { setup, type Person } from './helpers';

const ctx = setup('khata');
const today = todayIn('Asia/Kolkata');
const body = (over: object = {}) => ({ name: 'Sunita', kind: 'maid', phone: null, note: null, currency: 'INR', keepsBalance: true, monthlyMinor: null, nextDueOn: null, archived: false, baseVersion: null, ...over });
const make = async (p: Person, over: object = {}) => {
  const id = uuidv7();
  const r = await p.put(`/v1/khatas/${id}`, body(over));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  zKhata.parse(r.body);
  return id;
};
const entry = (khataId: string, kind: string, amount: number, over: object = {}) => ({ khataId, kind, amountMinor: String(amount), occurredOn: today, note: null, baseVersion: null, ...over });
const add = async (p: Person, khataId: string, kind: string, amount: number, over: object = {}) => {
  const id = uuidv7();
  const r = await p.put(`/v1/khata-entries/${id}`, entry(khataId, kind, amount, over));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  zKhataEntry.parse(r.body);
  return id;
};
const one = async (p: Person, id: string) => (await p.get('/v1/khatas')).body.find((k: { id: string }) => k.id === id);
const dates = async (p: Person, id: string) => (await p.get(`/v1/khatas/${id}/entries`)).body.map((e: { occurredOn: string }) => e.occurredOn);

it('keeps a running balance, and the total paid this month', async () => {
  const a = await ctx.signUp('Asha');
  const k = await make(a);
  await add(a, k, 'due', 500000);
  const paid = await add(a, k, 'paid', 200000);
  await add(a, k, 'received', 10000);
  await add(a, k, 'paid', 30000, { occurredOn: '2020-01-05' });
  expect(await one(a, k)).toMatchObject({ balanceMinor: '280000', monthMinor: '190000' });
  // Sent again after a lost answer, nothing doubles.
  expect((await a.put(`/v1/khata-entries/${paid}`, entry(k, 'paid', 200000))).body.version).toBe(1);
  expect((await a.put(`/v1/khata-entries/${paid}`, entry(k, 'paid', 250000, { baseVersion: 1 }))).body.version).toBe(2);
  const clash = await a.put(`/v1/khata-entries/${paid}`, entry(k, 'paid', 1, { baseVersion: 1 }));
  expect([clash.status, clash.body.error.code, clash.body.error.details.current.amountMinor]).toEqual([409, 'stale_version', '250000']);
  expect((await a.del(`/v1/khata-entries/${paid}?version=2`)).status).toBe(200);
  expect((await a.del(`/v1/khata-entries/${paid}`)).status).toBe(200);
  expect(await one(a, k)).toMatchObject({ balanceMinor: '480000', monthMinor: '-10000' });
  expect((await a.put(`/v1/khata-entries/${uuidv7()}`, entry(k, 'paid', 0))).status).toBeGreaterThanOrEqual(400);
});

it('is found by nobody but its owner', async () => {
  const [a, b] = [await ctx.signUp('Bela'), await ctx.signUp('Chen')];
  const k = await make(a);
  const e = await add(a, k, 'paid', 100);
  expect((await b.get('/v1/khatas')).body).toEqual([]);
  expect((await b.get(`/v1/khatas/${k}/entries`)).status).toBe(404);
  expect((await b.put(`/v1/khatas/${k}`, body({ baseVersion: 1 }))).status).toBe(409);
  expect((await b.put(`/v1/khata-entries/${uuidv7()}`, entry(k, 'paid', 5))).status).toBe(404);
  const own = await make(b);
  expect((await b.put(`/v1/khata-entries/${e}`, entry(own, 'paid', 5, { baseVersion: 1 }))).status).toBe(409);
  expect([(await b.del(`/v1/khatas/${k}`)).status, (await b.del(`/v1/khata-entries/${e}`)).status]).toEqual([404, 404]);
  expect(await one(a, k)).toMatchObject({ monthMinor: '100' });
});

it('adds the monthly amount on its day, once, and says so', async () => {
  const a = await ctx.signUp('Dina');
  const id = await make(a, { name: 'Mr Rao', kind: 'landlord', monthlyMinor: '1500000', nextDueOn: '2031-01-31', keepsBalance: false });
  expect((await one(a, id)).keepsBalance).toBe(true);
  expect(await dates(a, id)).toEqual([]);
  // 31 January has begun in India, though not yet in London.
  expect(await addKhataDues(ctx.db, new Date('2031-01-30T18:00:00Z'))).toEqual([]);
  expect(await addKhataDues(ctx.db, new Date('2031-01-30T19:00:00Z'))).toEqual([a.id]);
  expect(await addKhataDues(ctx.db, new Date('2031-01-30T19:00:00Z'))).toEqual([]);
  expect((await one(a, id)).nextDueOn).toBe('2031-02-28');
  const news = (await a.get('/v1/notifications')).body.notifications;
  expect(news.map((n: Record<string, unknown>) => [n.kind, n.title, n.entityType, n.entityId])).toEqual([['khata', 'Mr Rao: ₹15,000 is due', 'khata', id]]);

  // A server that was off for a while catches up, back on the 31st, with one message.
  await addKhataDues(ctx.db, new Date('2031-03-31T06:00:00Z'));
  expect(await dates(a, id)).toEqual(['2031-03-31', '2031-02-28', '2031-01-31']);
  expect((await a.get('/v1/notifications')).body.notifications).toHaveLength(2);
  expect(await one(a, id)).toMatchObject({ balanceMinor: '4500000', nextDueOn: '2031-04-30', version: 1 });

  // A month that was deleted does not come back, even when the date is set back.
  const [march] = (await a.get(`/v1/khatas/${id}/entries`)).body;
  expect(march.auto).toBe(true);
  await a.del(`/v1/khata-entries/${march.id}`);
  await ctx.db.update(khatas).set({ nextDueOn: '2031-03-31', dueDay: 31 }).where(eq(khatas.id, id));
  await addKhataDues(ctx.db, new Date('2031-03-31T06:00:00Z'));
  expect(await dates(a, id)).toEqual(['2031-02-28', '2031-01-31']);
});

it('adds past months when the first date is in the past, but not the months in the archive', async () => {
  const a = await ctx.signUp('Esha');
  const start = addDays(today, -40);
  const id = await make(a, { monthlyMinor: '1000', nextDueOn: start });
  expect((await dates(a, id)).length).toBe(2);
  expect((await a.get('/v1/notifications')).body.notifications).toEqual([]);
  expect((await a.put(`/v1/khatas/${uuidv7()}`, body({ monthlyMinor: '1000', nextDueOn: '1990-01-01' }))).status).toBe(422);
  expect((await a.put(`/v1/khatas/${uuidv7()}`, body({ monthlyMinor: '1000' }))).status).toBeGreaterThanOrEqual(400);

  expect((await a.put(`/v1/khatas/${id}`, body({ monthlyMinor: '1000', nextDueOn: start, archived: true, baseVersion: 1 }))).body.archivedAt).not.toBeNull();
  await ctx.db.update(khatas).set({ nextDueOn: start }).where(eq(khatas.id, id));
  expect(await addKhataDues(ctx.db)).toEqual([]);
  const back = (await a.put(`/v1/khatas/${id}`, body({ monthlyMinor: '1000', nextDueOn: start, baseVersion: 2 }))).body;
  expect([back.archivedAt, back.nextDueOn >= today]).toEqual([null, true]);
  expect((await dates(a, id)).filter((d: string) => d < today)).toHaveLength(2);
});

it('leaves out of the balance what was noted while none was kept', async () => {
  const a = await ctx.signUp('Fali');
  const id = await make(a, { name: 'Gym', kind: 'gym', keepsBalance: false });
  await add(a, id, 'paid', 90000);
  await a.put(`/v1/khatas/${id}`, body({ name: 'Gym', kind: 'gym', baseVersion: 1, currency: 'USD' }));
  await add(a, id, 'due', 5000);
  expect(await one(a, id)).toMatchObject({ balanceMinor: '5000', monthMinor: '90000', currency: 'INR' });
});

it('can be brought back for 30 days by its owner, with everything in it', async () => {
  const [a, b] = [await ctx.signUp('Hema'), await ctx.signUp('Isha')];
  const id = await make(a, { monthlyMinor: '1000', nextDueOn: addDays(today, 1) });
  await add(a, id, 'paid', 300);
  await a.del(`/v1/khatas/${id}?version=1`);
  expect((await a.get('/v1/khatas/deleted')).body).toMatchObject([{ id, name: 'Sunita', kind: 'maid' }]);
  expect([(await b.get('/v1/khatas/deleted')).body, (await b.post(`/v1/khatas/${id}/restore`)).status]).toEqual([[], 404]);
  // Its monthly day came while it was deleted.
  await ctx.db.update(khatas).set({ deletedAt: new Date(Date.now() - 29 * 86400_000), nextDueOn: today }).where(eq(khatas.id, id));
  await tidy(ctx.services);
  const back = await a.post(`/v1/khatas/${id}/restore`);
  expect([back.status, back.body.balanceMinor, back.body.version]).toEqual([200, '700', 3]);
  expect((await a.post(`/v1/khatas/${id}/restore`)).body.version).toBe(3);
  expect((await a.get('/v1/khatas/deleted')).body).toEqual([]);

  await ctx.db.update(khatas).set({ deletedAt: new Date(Date.now() - 31 * 86400_000) }).where(eq(khatas.id, id));
  expect([(await a.get('/v1/khatas/deleted')).body, (await a.post(`/v1/khatas/${id}/restore`)).status]).toEqual([[], 404]);
  await tidy(ctx.services);
  expect(await ctx.db.select().from(khataEntries).where(eq(khataEntries.khataId, id))).toEqual([]);
});

it('is gone with its owner, and after a delete', async () => {
  const a = await ctx.signUp('Gita');
  const [x, y] = [await make(a), await make(a)];
  await add(a, y, 'paid', 100);
  expect((await a.del(`/v1/khatas/${x}?version=9`)).status).toBe(409);
  expect((await a.del(`/v1/khatas/${x}?version=1`)).status).toBe(200);
  expect((await a.get('/v1/khatas')).body.map((k: { id: string }) => k.id)).toEqual([y]);
  expect((await a.put(`/v1/khata-entries/${uuidv7()}`, entry(x, 'paid', 5))).status).toBe(404);
  await deleteAccount(ctx.db, a.id, 'self');
  expect(await ctx.db.select().from(khatas).where(eq(khatas.userId, a.id))).toEqual([]);
  expect(await ctx.db.select().from(khataEntries).where(eq(khataEntries.khataId, y))).toEqual([]);
  expect(await ctx.db.select().from(notifications).where(eq(notifications.userId, a.id))).toEqual([]);
});
