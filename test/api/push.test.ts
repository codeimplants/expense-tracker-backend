import { generateKeyPairSync, verify } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { uuidv7 } from '@app/contract';
import { beforeEach, describe, expect, it } from 'vitest';
import { notifications, pushTokens } from '../../src/db/schema';
import { createFirebase, type PushMessage, type PushResult } from '../../src/services/push';
import { runDueRules } from '../../src/services/recurring';
import { edit, expenseBody, makeGroup, setup, type Json, type Person } from './helpers';

const sent: PushMessage[] = [];
let answer: (m: PushMessage) => PushResult = () => 'sent';
const ctx = setup('push', { pushSender: async (m) => { sent.push(m); return answer(m); } });
const phone = (n: string) => `phone-token-${n}-0123456789`;
const on = async (p: Pick<Person, 'put'>, n: string, language = 'en') => expect((await p.put('/v1/me/push', { token: phone(n), language })).status).toBe(200);
/** News travels through PostgreSQL first, as it does between servers. */
const arrived = async (n: number) => { for (let i = 0; i < 100 && sent.length < n; i++) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 60)); return sent.map((m) => [m.token, m.title, m.body]); };
const quiet = async () => { await new Promise((r) => setTimeout(r, 250)); return sent.map((m) => m.title); };
beforeEach(async () => { await quiet(); sent.length = 0; answer = () => 'sent'; });

it('tells the people in an expense, in the language of their phone', async () => {
  const [a, b, c, d] = [await ctx.signUp('Abe'), await ctx.signUp('Bea'), await ctx.signUp('Cid'), await ctx.signUp('Dot')];
  const g = await makeGroup(ctx, [a, b, c, d]);
  await on(a, 'a'); await on(b, 'b'); await on(c, 'c', 'hi'); await on(d, 'd');
  const body = expenseBody(g.id, g.m.Abe!, [g.m.Abe!, g.m.Bea!, g.m.Cid!], 90000n);
  const saved = (await a.put(`/v1/expenses/${body.id}`, body)).body;
  // Not the one who added it, and not somebody without a part in it.
  expect((await arrived(2)).sort()).toEqual([[phone('b'), 'Abe added Dinner', 'You owe ₹300 in Goa trip.'], [phone('c'), 'Abe ने Dinner जोड़ा', 'Goa trip में आपको ₹300 देने हैं।']]);
  expect(sent[0]!.data).toMatchObject({ entityType: 'expense', entityId: body.id, groupId: g.id });

  // Sent again by a phone that lost the answer, and an edit that changes nobody's part: silence.
  sent.length = 0;
  await a.put(`/v1/expenses/${body.id}`, body);
  const noted = (await a.put(`/v1/expenses/${body.id}`, edit(saved, { notes: 'By the beach' }))).body;
  expect(await quiet()).toEqual([]);

  const less = expenseBody(g.id, g.m.Abe!, [g.m.Abe!, g.m.Bea!], 90000n, { id: body.id });
  const changed = (await b.put(`/v1/expenses/${body.id}`, { ...less, baseVersion: noted.version })).body;
  expect((await arrived(2)).sort()).toEqual([[phone('a'), 'Bea changed Dinner', 'You get back ₹450 in Goa trip.'], [phone('c'), 'Bea ने Dinner बदला', 'अब आप इसमें शामिल नहीं हैं।']]);
  sent.length = 0;
  await a.del(`/v1/expenses/${body.id}?version=${changed.version}`);
  expect(await arrived(1)).toEqual([[phone('b'), 'Abe deleted Dinner', 'In Goa trip.']]);
  sent.length = 0;
  await a.post(`/v1/expenses/${body.id}/restore`);
  expect(await arrived(1)).toEqual([[phone('b'), 'Abe added Dinner', 'You owe ₹450 in Goa trip.']]);
});

it('tells both sides of a payment, and stays silent about an import', async () => {
  const [a, b, c] = [await ctx.signUp('Eli'), await ctx.signUp('Fay'), await ctx.signUp('Gus')];
  const g = await makeGroup(ctx, [a, b, c]);
  await on(a, 'e'); await on(b, 'f'); await on(c, 'g');
  const pay = () => expenseBody(g.id, g.m.Eli!, [g.m.Fay!], 50000n, { kind: 'transfer', splitType: 'exact', inputs: [50000n], description: 'Payment' });
  await a.post('/v1/transfers', [pay()]);
  expect(await arrived(1)).toEqual([[phone('f'), 'Eli recorded a payment', 'Eli paid you ₹500.']]);
  sent.length = 0;
  await c.post('/v1/transfers', [pay()]);
  expect((await arrived(2)).sort()).toEqual([[phone('e'), 'Gus recorded a payment', 'You paid Fay ₹500.'], [phone('f'), 'Gus recorded a payment', 'Eli paid you ₹500.']]);
  sent.length = 0;
  const batchId = uuidv7();
  expect((await a.post(`/v1/groups/${g.id}/import`, { batchId, expenses: [expenseBody(g.id, g.m.Eli!, [g.m.Fay!], 700n, { batchId, importKey: 'k1' })] })).body.added).toBe(1);
  expect(await quiet()).toEqual([]);
});

it('does not announce what was not saved', async () => {
  const [a, b] = [await ctx.signUp('Hal'), await ctx.signUp('Ivy')];
  const g = await makeGroup(ctx, [a, b]);
  await on(b, 'i');
  const good = expenseBody(g.id, g.m.Hal!, [g.m.Ivy!], 100n, { kind: 'transfer', splitType: 'exact', inputs: [100n] });
  expect((await a.post('/v1/transfers', [good, { ...expenseBody(g.id, g.m.Hal!, [g.m.Ivy!], 100n, { kind: 'transfer', splitType: 'exact', inputs: [100n] }), amountMinor: '999' }])).status).toBeGreaterThanOrEqual(400);
  expect(await quiet()).toEqual([]);
});

it('tells the owner too when an expense repeats', async () => {
  const [a, b] = [await ctx.signUp('Jon'), await ctx.signUp('Kay')];
  const g = await makeGroup(ctx, [a, b]);
  await on(a, 'j'); await on(b, 'k');
  const { id: _i, groupId: _g, occurredOn: _o, baseVersion: _b, ...template } = expenseBody(g.id, g.m.Jon!, [g.m.Jon!, g.m.Kay!], 2000n, { description: 'Rent' });
  const id = uuidv7();
  const day = new Date().toISOString().slice(0, 10);
  const made = await a.put(`/v1/recurring/${id}`, { groupId: g.id, frequency: 'monthly', interval: 1, startOn: day, untilOn: null, maxCount: null, timezone: 'Asia/Kolkata', template, active: true, baseVersion: null });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  await runDueRules(ctx.db, ctx.services.rates, new Date(Date.now() + 24 * 3600_000), id);
  expect((await arrived(2)).map((x) => x[1]).every((x) => x === 'Rent was added again')).toBe(true);
  expect(new Set(sent.map((m) => m.token))).toEqual(new Set([phone('j'), phone('k')]));
});

describe('phones', () => {
  const remind = async (from: Person, g: Json, to: string) => expect((await from.post('/v1/reminders', { groupId: g.id, memberId: g.m[to], message: 'Rahul added milk' })).status).toBe(200);
  it('stops after signing out, forgets a removed app, and tries again when Firebase is busy', async () => {
    const [a, b] = [await ctx.signUp('Lou'), await ctx.signUp('Mia')];
    const g = await makeGroup(ctx, [a, b]);
    const debt = expenseBody(g.id, g.m.Lou!, [g.m.Mia!], 5000n);
    await a.put(`/v1/expenses/${debt.id}`, debt);
    const again = ctx.as((await ctx.app.inject({ method: 'POST', url: '/v1/auth/sign-in', payload: { email: b.email, password: 'correct horse' } })).json().accessToken);
    await quiet(); sent.length = 0;
    await on(b, 'm1', 'mr'); await on(again, 'm2');
    // What a person wrote is never translated, even when it looks like one of the app's own sentences.
    await remind(a, g, 'Mia');
    expect((await arrived(2)).sort()).toEqual([[phone('m1'), 'Lou यांच्याकडून आठवण', 'Rahul added milk'], [phone('m2'), 'Reminder from Lou', 'Rahul added milk']]);

    sent.length = 0;
    await again.post('/v1/me/sign-out');
    answer = () => 'later';
    await remind(a, g, 'Mia');
    expect((await arrived(1)).map((x) => x[0])).toEqual([phone('m1')]);
    answer = () => 'sent';
    sent.length = 0;
    await ctx.services.push.deliver();
    expect(sent.map((m) => m.token)).toEqual([phone('m1')]);
    await ctx.services.push.deliver();
    expect(sent).toHaveLength(1);

    answer = () => 'gone';
    await remind(a, g, 'Mia');
    await arrived(2);
    expect(await ctx.db.select().from(pushTokens).where(eq(pushTokens.userId, b.id))).toEqual([]);
  });
  it('moves a phone to whoever signs in on it, and can be turned off', async () => {
    const [a, b] = [await ctx.signUp('Ned'), await ctx.signUp('Ola')];
    await on(a, 'shared'); await on(b, 'shared');
    expect((await ctx.db.select().from(pushTokens).where(eq(pushTokens.token, phone('shared')))).map((t) => t.userId)).toEqual([b.id]);
    await b.del('/v1/me/push');
    expect(await ctx.db.select().from(pushTokens).where(eq(pushTokens.userId, b.id))).toEqual([]);
    expect((await a.put('/v1/me/push', { token: phone('x'), language: 'fr' })).status).toBe(400);
  });
  it('leaves old news in the app', async () => {
    const a = await ctx.signUp('Pia');
    await on(a, 'p');
    await ctx.db.insert(notifications).values({ id: uuidv7(), userId: a.id, kind: 'reminder', title: 'Old', body: 'Old', createdAt: new Date(Date.now() - 2 * 3600_000) });
    await ctx.services.push.deliver();
    expect(sent).toEqual([]);
  });
});

it('signs in to Firebase once and understands its answers', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const calls: { url: string; init: RequestInit }[] = [];
  let status = 200, text = '{}';
  const load = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return url.includes('oauth2') ? new Response(JSON.stringify({ access_token: 'pass', expires_in: 3600 })) : new Response(text, { status });
  }) as unknown as typeof fetch;
  const send = createFirebase({ projectId: 'p1', clientEmail: 'x@p1.example', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string }, load);
  const m = { token: 't', title: 'A', body: 'B', data: { id: '1' } };
  expect(await Promise.all([send(m), send(m)])).toEqual(['sent', 'sent']);
  expect(calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(1);
  const [head, claims, mark] = (calls[0]!.init.body as URLSearchParams).get('assertion')!.split('.');
  expect(verify('RSA-SHA256', Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(mark!, 'base64url'))).toBe(true);
  expect(calls[1]!.url).toBe('https://fcm.googleapis.com/v1/projects/p1/messages:send');
  [status, text] = [404, '{"error":{"details":[{"errorCode":"UNREGISTERED"}]}}'];
  expect(await send(m)).toBe('gone');
  [status, text] = [503, 'busy'];
  expect(await send(m)).toBe('later');
  [status, text] = [400, 'bad icon'];
  await expect(send(m)).rejects.toThrow('refused');
});
