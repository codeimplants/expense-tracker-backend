import { uuidv7 } from '@app/contract';
import { invites } from '../../src/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { expenseBody, makeGroup, setup, type Json } from './helpers';

const ctx = setup('people');

describe('accounts', () => {
  it('resets a password with a single-use link and ends old sessions', async () => {
    const a = await ctx.signUp('Abe');
    const post = (url: string, payload: object) => ctx.app.inject({ method: 'POST', url: `/v1/auth/${url}`, payload });
    expect((await post('password/forgot', { email: a.email })).statusCode).toBe(200);
    expect((await post('password/forgot', { email: 'nobody@example.com' })).statusCode).toBe(200); // says nothing about who has an account
    const mail = ctx.mail.filter((m) => m.subject.startsWith('Reset'));
    expect(mail).toHaveLength(1);
    const token = /token=([\w-]+)/.exec(mail[0]!.text)![1]!;
    expect((await post('password/reset', { token, password: 'battery staple' })).statusCode).toBe(200);
    expect((await post('password/reset', { token, password: 'battery staple 2' })).statusCode).toBe(400);
    expect((await a.get('/v1/me')).status).toBe(401);
    expect((await post('sign-in', { email: a.email, password: 'correct horse' })).statusCode).toBe(401);
    expect((await post('sign-in', { email: a.email, password: 'battery staple' })).statusCode).toBe(200);
  });

  it('keeps the group history when an account is deleted', async () => {
    const [b, c] = [await ctx.signUp('Bea'), await ctx.signUp('Cal')];
    const g = await makeGroup(ctx, [b, c]);
    const body = expenseBody(g.id, g.m.Bea!, [g.m.Bea!, g.m.Cal!], 3000n);
    await b.put(`/v1/expenses/${body.id}`, body);
    const del = (password: string) => ctx.app.inject({ method: 'POST', url: '/v1/me/delete', headers: { authorization: `Bearer ${b.token}` }, payload: { password } });
    expect((await del('wrong password')).statusCode).toBe(422);
    expect((await b.get('/v1/me')).status).toBe(200);
    expect((await del('correct horse')).statusCode).toBe(200);
    expect((await b.get('/v1/me')).status).toBe(401);
    const group = (await c.get(`/v1/groups/${g.id}`)).body;
    expect(group.members.find((m: Json) => m.id === g.m.Bea)).toMatchObject({ name: 'Bea', userId: null, active: true });
    expect([group.myRole, group.balances.length]).toEqual(['owner', 2]);
    const feed = (await c.get(`/v1/activity?groupId=${g.id}`)).body.activity;
    expect(feed.find((x: Json) => x.entityId === body.id)).toMatchObject({ actorName: 'Bea', actorUserId: null });
  });
});

describe('friends and invites', () => {
  it('keeps the member ids an offline app chose for a new friend', async () => {
    const f = await ctx.signUp('Fay');
    const [friendId, directGroupId, myMemberId, memberId] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    await f.put(`/v1/friends/${friendId}`, { name: 'Gus', email: null, phone: null, upiId: null, baseVersion: null, directGroupId, currency: 'INR', myMemberId, memberId });
    const { members } = (await f.get(`/v1/groups/${directGroupId}`)).body;
    expect(members.map((m: Json) => [m.id, m.name]).sort()).toEqual([[myMemberId, 'Fay'], [memberId, 'Gus']].sort());
  });
  it('adds a friend by name, then lets them claim their place and nothing else', async () => {
    const [d, e] = [await ctx.signUp('Dan'), await ctx.signUp('Eva')];
    const friendId = uuidv7();
    const directGroupId = uuidv7();
    const f = await d.put(`/v1/friends/${friendId}`, { name: 'Eva', email: null, phone: null, upiId: 'eva@okbank', baseVersion: null, directGroupId, currency: 'INR' });
    expect(f.body).toMatchObject({ name: 'Eva', directGroupId, userId: null });
    await d.put(`/v1/friends/${friendId}`, { name: 'Eva', email: null, phone: null, upiId: null, baseVersion: null, directGroupId });
    const all = (await d.get('/v1/overview')).body;
    expect([all.groups.length, all.friends.length, all.groups[0].hidden]).toEqual([1, 1, true]);
    // The same friend in a normal group as well.
    const g = await makeGroup(ctx, [d]);
    const m2 = uuidv7();
    await d.put(`/v1/groups/${g.id}/members/${m2}`, { name: 'Eva', email: null, phone: null, upiId: null, defaultWeight: 1000, active: true, friendId, baseVersion: null });

    const link = (await d.post(`/v1/groups/${directGroupId}/invites`)).body;
    const stored = await ctx.db.select().from(invites).where(eq(invites.id, link.invite.id));
    expect(JSON.stringify(stored)).not.toContain(link.token);
    const look = (await e.get(`/v1/invites/token/${link.token}`)).body;
    expect([look.mustClaim, look.invitedBy, look.claimable.map((x: Json) => x.name)]).toEqual([true, 'Dan', ['Eva']]);
    expect((await e.post(`/v1/invites/token/${link.token}/accept`, { memberId: null })).status).toBe(422);
    expect((await e.post(`/v1/invites/token/${link.token}/accept`, { memberId: look.claimable[0].id })).status).toBe(200);
    expect((await e.get('/v1/overview')).body.groups).toHaveLength(1); // not the other group yet
    expect((await e.get(`/v1/groups/${g.id}`)).status).toBe(404);
    expect((await d.get('/v1/overview')).body.friends[0].userId).toBe(e.id);
    expect((await d.post(`/v1/friends/${friendId}/connect`)).body.connected).toBe(1);
    expect((await e.get(`/v1/groups/${g.id}`)).status).toBe(200);
    expect((await d.get('/v1/notifications')).body.notifications[0].title).toBe('Eva joined');
  });

  it('refuses expired, cancelled and already claimed invites', async () => {
    const [h, i, j] = [await ctx.signUp('Hana'), await ctx.signUp('Ian'), await ctx.signUp('Jo')];
    const g = await makeGroup(ctx, [h], ['Ian']);
    const link = (await h.post(`/v1/groups/${g.id}/invites`)).body;
    const accept = (p: typeof i, memberId: string | null, token = link.token) => p.post(`/v1/invites/token/${token}/accept`, { memberId });
    const both = await Promise.all([accept(i, g.m.Ian!), accept(j, g.m.Ian!)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = both[0]!.status === 409 ? i : j;
    expect((await accept(loser, null)).status).toBe(200);
    expect((await h.get(`/v1/groups/${g.id}`)).body.members).toHaveLength(3);
    await h.del(`/v1/invites/${link.invite.id}`);
    const k = await ctx.signUp('Kay');
    expect((await accept(k, null)).status).toBe(404);
    const second = (await h.post(`/v1/groups/${g.id}/invites`)).body;
    await ctx.db.update(invites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invites.id, second.invite.id));
    expect((await accept(k, null, second.token)).status).toBe(404);
  });

  it('cancels personal links once that person has joined', async () => {
    const [o, q, r] = [await ctx.signUp('Oli'), await ctx.signUp('Quin'), await ctx.signUp('Ria')];
    const g = await makeGroup(ctx, [o], ['Quin']);
    const links = [];
    for (let n = 0; n < 2; n++) links.push((await o.post(`/v1/groups/${g.id}/invites`, { memberId: g.m.Quin })).body);
    const open = (await o.post(`/v1/groups/${g.id}/invites`)).body;
    expect((await q.post(`/v1/invites/token/${links[0].token}/accept`, { memberId: g.m.Quin })).status).toBe(200);
    for (const l of links) expect((await r.get(`/v1/invites/token/${l.token}`)).status).toBe(404);
    expect((await o.get(`/v1/groups/${g.id}/invites`)).body.map((x: Json) => x.id)).toEqual([open.invite.id]);
  });

  it('comments, notifies the people involved, and reminds only people who owe', async () => {
    const [l, m, n] = [await ctx.signUp('Lia'), await ctx.signUp('Moe'), await ctx.signUp('Ned')];
    const g = await makeGroup(ctx, [l, m, n]);
    const body = expenseBody(g.id, g.m.Lia!, [g.m.Lia!, g.m.Moe!], 3000n);
    await l.put(`/v1/expenses/${body.id}`, body);
    const id = uuidv7();
    for (let x = 0; x < 2; x++) expect((await l.put(`/v1/comments/${id}`, { expenseId: body.id, body: 'Was this right?' })).status).toBe(200);
    expect((await m.get('/v1/notifications')).body.notifications.filter((x: Json) => x.kind !== 'expense')).toHaveLength(1);
    expect((await n.get('/v1/notifications')).body.notifications.filter((x: Json) => x.kind !== 'expense')).toHaveLength(0);
    expect((await m.del(`/v1/comments/${id}`)).status).toBe(404);
    const r = await l.post('/v1/reminders', { groupId: g.id, memberId: g.m.Moe, message: 'Could you send this today?' });
    expect(r.body).toMatchObject({ emailed: true, inApp: true });
    expect(ctx.mail.at(-1)).toMatchObject({ to: m.email });
    expect(ctx.mail.at(-1)!.text).toContain('₹15');
    expect((await l.post('/v1/reminders', { groupId: g.id, memberId: g.m.Ned, message: 'x' })).body.error.code).toBe('nothing_owed');
  });

  it('settles with one friend in several groups, all or nothing', async () => {
    const [o, p] = [await ctx.signUp('Ola'), await ctx.signUp('Pam')];
    const gs = [await makeGroup(ctx, [o, p]), await makeGroup(ctx, [o, p])];
    for (const g of gs) { const b = expenseBody(g.id, g.m.Ola!, [g.m.Pam!], 700n); await o.put(`/v1/expenses/${b.id}`, b); }
    const pay = (g: (typeof gs)[0]) => expenseBody(g.id, g.m.Pam!, [g.m.Ola!], 700n, { kind: 'transfer', splitType: 'exact', inputs: [700n] });
    const bad = await p.post('/v1/transfers', [pay(gs[0]!), { ...pay(gs[1]!), amountMinor: '1' }]);
    expect(bad.status).toBe(422);
    expect((await p.get(`/v1/groups/${gs[0]!.id}`)).body.balances).toHaveLength(2);
    expect((await p.post('/v1/transfers', gs.map(pay))).status).toBe(200);
    expect((await p.get('/v1/overview')).body.groups.flatMap((g: Json) => g.balances)).toEqual([]);
  });
});
