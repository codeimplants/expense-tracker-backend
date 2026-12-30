import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { joinRequests } from '../../src/db/schema';
import { expenseBody, makeGroup, setRole, setup, type Json } from './helpers';

const ctx = setup('joining');

it('lets somebody ask with the group’s ID, and an admin let them in', async () => {
  const [a, b, c] = [await ctx.signUp('Ana'), await ctx.signUp('Bea'), await ctx.signUp('Cal')];
  const g = await makeGroup(ctx, [a, b], ['Dev']);
  const code = (await b.get(`/v1/groups/${g.id}`)).body.joinCode as string;
  expect(code).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
  const typed = `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase();
  expect((await c.get(`/v1/join-codes/${typed}`)).body).toEqual({ groupId: null, groupName: 'Goa trip', groupType: 'trip', people: 3, state: 'none' });
  expect((await b.get(`/v1/join-codes/${code}`)).body).toMatchObject({ groupId: g.id, state: 'member' });
  for (let i = 0; i < 2; i++) expect((await c.post(`/v1/join-codes/${typed}/request`)).body.state).toBe('waiting');
  expect((await c.get('/v1/me/join-requests')).body).toEqual([{ code, groupName: 'Goa trip', groupType: 'trip' }]);
  // Asking opens nothing, and only admins hear of it, once.
  expect((await c.get(`/v1/groups/${g.id}`)).status).toBe(404);
  const news = async (p: typeof a, kind: string) => (await p.get('/v1/notifications')).body.notifications.filter((n: Json) => n.kind === kind).length;
  expect([await news(a, 'join_request'), await news(b, 'join_request')]).toEqual([1, 0]);
  expect([(await a.get(`/v1/groups/${g.id}`)).body.joinRequests, (await b.get(`/v1/groups/${g.id}`)).body.joinRequests]).toEqual([1, 0]);
  const list = `/v1/groups/${g.id}/join-requests`;
  expect((await b.get(list)).status).toBe(403);
  const [r] = (await a.get(list)).body;
  expect(r.name).toBe('Cal');
  for (const p of [b, c]) expect([403, 404]).toContain((await p.post(`${list}/${r.id}/approve`)).status);
  // Dev was on the list by name, and Cal takes that place with its balance.
  const e = expenseBody(g.id, g.m.Ana!, [g.m.Dev!], 500n);
  await a.put(`/v1/expenses/${e.id}`, e);
  expect((await a.post(`${list}/${r.id}/approve`, { memberId: g.m.Bea })).status).toBe(409);
  expect((await a.post(`${list}/${r.id}/approve`, { memberId: g.m.Dev })).status).toBe(200);
  const seen = (await c.get(`/v1/groups/${g.id}`)).body;
  expect([seen.myMemberId, seen.myRole, seen.debts[0].from]).toEqual([g.m.Dev, 'write', g.m.Dev]);
  expect([await news(c, 'joined'), await news(b, 'joined')]).toEqual([1, 1]);
  expect((await a.post(`${list}/${r.id}/approve`)).status).toBe(404);
  expect((await a.get(`/v1/activity?groupId=${g.id}`)).body.activity.some((x: Json) => x.action === 'admitted')).toBe(true);
});

it('says no, makes them wait before asking again, and lets every admin decide', async () => {
  const [a, b, c] = [await ctx.signUp('Eli'), await ctx.signUp('Fay'), await ctx.signUp('Gus')];
  const g = await makeGroup(ctx, [a, b]);
  await setRole(ctx, g.m.Fay!, 'owner');
  const { joinCode } = (await a.get(`/v1/groups/${g.id}`)).body;
  const ask = () => c.post(`/v1/join-codes/${joinCode}/request`);
  const list = `/v1/groups/${g.id}/join-requests`;
  await ask();
  expect((await c.del(`/v1/join-codes/${joinCode}/request`)).body.state).toBe('none');
  await ask();
  expect((await b.post(`${list}/${(await b.get(list)).body[0].id}/decline`)).status).toBe(200);
  expect((await c.get(`/v1/join-codes/${joinCode}`)).body.state).toBe('declined');
  await c.del(`/v1/join-codes/${joinCode}/request`); // no way around the wait
  expect((await ask()).status).toBe(429);
  expect((await a.get(list)).body).toEqual([]);
  await ctx.db.update(joinRequests).set({ declinedAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(joinRequests.groupId, g.id));
  expect((await ask()).body.state).toBe('waiting');
  expect((await a.post(`${list}/${(await a.get(list)).body[0].id}/approve`)).body.members.map((m: Json) => m.name)).toContain('Gus');
  // Somebody who left gets their old place back.
  await c.post(`/v1/groups/${g.id}/leave`);
  await ask();
  const again = (await a.post(`${list}/${(await a.get(list)).body[0].id}/approve`)).body;
  expect(again.members.filter((m: Json) => m.name === 'Gus')).toHaveLength(1);
});

it('changes or turns off the ID, and gives none to a balance between two people', async () => {
  const [a, b] = [await ctx.signUp('Hal'), await ctx.signUp('Ivy')];
  const g = await makeGroup(ctx, [a]);
  const { joinCode } = (await a.get(`/v1/groups/${g.id}`)).body;
  const next = (await a.post(`/v1/groups/${g.id}/join-code`)).body.joinCode;
  expect(next).not.toBe(joinCode);
  expect([(await b.get(`/v1/join-codes/${joinCode}`)).status, (await b.get(`/v1/join-codes/${next}`)).status, (await b.get('/v1/join-codes/nonsense')).status]).toEqual([404, 200, 400]);
  await b.post(`/v1/join-codes/${next}/request`);
  expect((await b.post(`/v1/groups/${g.id}/join-code`)).status).toBe(404);
  expect((await a.del(`/v1/groups/${g.id}/join-code`)).body.joinCode).toBeNull();
  expect((await b.get(`/v1/join-codes/${next}`)).status).toBe(404);
  const pair = await makeGroup(ctx, [a], ['Jo'], {});
  await ctx.db.execute(`update groups set hidden = true where id = '${pair.id}'`);
  expect((await a.post(`/v1/groups/${pair.id}/join-code`)).status).toBe(422);
});
