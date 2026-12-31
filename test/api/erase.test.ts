import { LIMITS, uuidv7 } from '@app/contract';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { attachments, categoryMemory, friends, groups, joinRequests, notifications, recurringRuns } from '../../src/db/schema';
import { eraseGroups } from '../../src/services/erase';
import { expenseBody, makeGroup, setup, type Person } from './helpers';

const ctx = setup('erase');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const day = (n: number) => new Date(Date.now() - n * 86400_000);

/** A group with something in every table that can belong to one. */
async function fullGroup(p: Person) {
  const g = await makeGroup(ctx, [p], ['Bela']);
  const ok = async (r: Promise<{ status: number; body: unknown }>) => { const x = await r; if (x.status !== 200) throw new Error(JSON.stringify(x.body)); };
  const [category, live, rule, photo] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  await ok(p.put(`/v1/groups/${g.id}/categories/${category}`, { name: 'Boats', icon: 'plane', color: '#112233' }));
  const body = expenseBody(g.id, g.m[p.name]!, [g.m[p.name]!, g.m.Bela!], 10000n, { categoryId: category });
  await ok(p.put(`/v1/expenses/${body.id}`, body));
  const meal = { ...expenseBody(g.id, g.m[p.name]!, [g.m.Bela!], 500n), splitType: 'itemized', items: [{ id: uuidv7(), name: 'Tea', kind: 'item', amountMinor: '500', members: [{ memberId: g.m.Bela, weight: '1' }] }], shares: [{ memberId: g.m.Bela, amountMinor: '500', inputValue: null }] };
  await ok(p.put(`/v1/expenses/${meal.id}`, meal));
  await ok(p.del(`/v1/expenses/${meal.id}`));
  await ok(p.put(`/v1/notes/${uuidv7()}`, { groupId: g.id, title: 'Door code', body: '1234', baseVersion: null }));
  await ok(p.put(`/v1/comments/${uuidv7()}`, { expenseId: body.id, body: 'hello' }));
  await ok(p.post(`/v1/groups/${g.id}/invites`));
  await ctx.db.insert(joinRequests).values({ id: uuidv7(), groupId: g.id, userId: p.id });
  await ok(p.post(`/v1/live-splits/${live}`, { groupId: g.id, title: 'Bill', currency: 'INR', items: [{ id: uuidv7(), name: 'Tea', kind: 'item', amountMinor: '100' }] }));
  const { id: _i, groupId: _g, baseVersion: _b, occurredOn: _o, ...template } = body;
  await ok(p.put(`/v1/recurring/${rule}`, { groupId: g.id, frequency: 'monthly', startOn: '2099-01-01', timezone: 'Asia/Kolkata', active: true, template, baseVersion: null }));
  await ctx.db.insert(recurringRuns).values({ ruleId: rule, occursOn: '2026-01-01', expenseId: body.id });
  await ctx.db.insert(categoryMemory).values({ userId: p.id, phrase: `boat ${g.id}`, categoryId: category });
  await ctx.db.insert(notifications).values({ id: uuidv7(), userId: p.id, kind: 'reminder', title: 'x', body: 'x', groupId: g.id });
  const b = 'xxBOUNDxx';
  const res = await ctx.app.inject({
    method: 'PUT', url: `/v1/attachments/${photo}?groupId=${g.id}&expenseId=${body.id}`, headers: { authorization: `Bearer ${p.token}`, 'content-type': `multipart/form-data; boundary=${b}` },
    payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`), PNG, Buffer.from(`\r\n--${b}--\r\n`)]),
  });
  if (res.statusCode !== 200) throw new Error(res.body);
  const [file] = await ctx.db.select().from(attachments).where(eq(attachments.id, photo));
  return { id: g.id, file: file!.storageKey };
}
/** How many rows every table has. */
async function rows(): Promise<Record<string, number>> {
  const { rows: tables } = await ctx.pool.query<{ t: string }>("select tablename as t from pg_tables where schemaname = 'public' order by 1");
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await ctx.pool.query<{ n: string }>(`select count(*) as n from "${t}"`)).rows[0]!.n);
  return out;
}
const deletedSince = (id: string, days: number) => ctx.db.update(groups).set({ deletedAt: day(days) }).where(eq(groups.id, id));
const has = (key: string) => ctx.services.storage.get(key, 'large').then((x) => !!x, () => false);

it('keeps a deleted group for 90 days, then erases it with everything in it and nothing else', async () => {
  expect(LIMITS.restoreDays).toBe(90);
  const p = await ctx.signUp('Asha');
  const kept = await fullGroup(p);
  const before = await rows();
  const gone = await fullGroup(p);
  const grown = await rows();
  // The test means nothing for a table that got no rows.
  expect(Object.keys(grown).filter((t) => grown[t] === before[t]).sort()).toEqual(['attempts', 'deleted_users', 'email_tokens', 'exchange_rates', 'friends', 'khata_entries', 'khatas', 'live_split_claims', 'live_split_guests', 'otp_challenges', 'push_tokens', 'sessions', 'users']);

  await p.del(`/v1/groups/${gone.id}`);
  await deletedSince(gone.id, 89);
  expect(await eraseGroups(ctx.services)).toBe(0);
  expect((await p.get('/v1/groups/deleted')).body).toHaveLength(1);
  expect((await p.post(`/v1/groups/${gone.id}/restore`)).status).toBe(200);

  const [friend] = await ctx.db.insert(friends).values({ id: uuidv7(), ownerUserId: p.id, name: 'Bela', directGroupId: gone.id }).returning();
  await deletedSince(gone.id, 91);
  expect((await p.get('/v1/groups/deleted')).body).toHaveLength(0);
  expect((await p.post(`/v1/groups/${gone.id}/restore`)).status).toBe(404);
  expect([await has(gone.file), await eraseGroups(ctx.services), await has(gone.file), await has(kept.file)]).toEqual([true, 1, false, true]);
  expect(await rows()).toEqual({ ...before, friends: before.friends! + 1 });
  expect((await ctx.db.select().from(friends).where(eq(friends.id, friend!.id)))[0]!.directGroupId).toBeNull();
  expect((await p.get(`/v1/groups/${kept.id}`)).body.expenseCount).toBe(1);
  expect(await eraseGroups(ctx.services)).toBe(0);
});
