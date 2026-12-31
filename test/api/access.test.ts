import { uuidv7 } from '@app/contract';
import { activityLog, attachments, expenses } from '../../src/db/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { tidy } from '../../src/services/jobs';
import { edit, expenseBody, groupBody, makeGroup, setRole, setup } from './helpers';

const ctx = setup('access');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const upload = (token: string, id: string, query: string, data = PNG) => {
  const b = 'xxBOUNDxx';
  return ctx.app.inject({
    method: 'PUT', url: `/v1/attachments/${id}?${query}`, headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${b}` },
    payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]),
  });
};

it('needs a sign-in', async () => {
  const nobody = ctx.as('');
  for (const url of ['/v1/me', '/v1/overview', `/v1/groups/${uuidv7()}`, '/v1/activity', '/v1/search']) expect((await nobody.get(url)).status).toBe(401);
});

it('keeps outsiders out of every group route', async () => {
  const [asha, eve] = [await ctx.signUp('Asha'), await ctx.signUp('Eve')];
  const g = await makeGroup(ctx, [asha], ['Bela']);
  const body = expenseBody(g.id, g.m.Asha!, [g.m.Asha!, g.m.Bela!], 10000n);
  expect((await asha.put(`/v1/expenses/${body.id}`, body)).status).toBe(200);
  const note = uuidv7();
  await asha.put(`/v1/notes/${note}`, { groupId: g.id, title: 'Door code', body: '1234', baseVersion: null });
  const photo = uuidv7();
  expect((await upload(asha.token, photo, `groupId=${g.id}&expenseId=${body.id}`)).statusCode).toBe(200);
  const comment = uuidv7();
  await asha.put(`/v1/comments/${comment}`, { expenseId: body.id, body: 'hello' });
  const rule = uuidv7();
  const { id: _i, groupId: _g, baseVersion: _b, occurredOn: _o, ...template } = body;
  expect((await asha.put(`/v1/recurring/${rule}`, { groupId: g.id, frequency: 'monthly', startOn: '2099-01-01', timezone: 'Asia/Kolkata', active: true, template, baseVersion: null })).status).toBe(200);
  const live = uuidv7();
  await asha.post(`/v1/live-splits/${live}`, { groupId: g.id, title: 'Bill', currency: 'INR', items: [{ id: uuidv7(), name: 'Tea', kind: 'item', amountMinor: '100' }] });
  const invite = (await asha.post(`/v1/groups/${g.id}/invites`)).body.invite.id;

  const reads = [`groups/${g.id}`, `groups/${g.id}/expenses`, `groups/${g.id}/totals`, `groups/${g.id}/explain?memberId=${g.m.Asha}&currency=INR`, `groups/${g.id}/export`, `groups/${g.id}/notes`, `groups/${g.id}/recurring`, `groups/${g.id}/invites`,
    `groups/${g.id}/live-splits`, `groups/${g.id}/convert-preview?currency=USD`, `activity?groupId=${g.id}`, `expenses/${body.id}`, `expenses/${body.id}/comments`, `attachments/${photo}`, `live-splits/${live}`, `people/m_${g.m.Bela}/export`];
  for (const url of reads) expect([url, (await eve.get(`/v1/${url}`)).status]).toEqual([url, 404]);

  const writes: [string, Promise<{ status: number }>][] = [
    ['edit group', eve.put(`/v1/groups/${g.id}`, groupBody({ baseVersion: 1 }))],
    ['add member', eve.put(`/v1/groups/${g.id}/members/${uuidv7()}`, { name: 'Eve', email: null, phone: null, upiId: null, defaultWeight: 1000, active: true, friendId: null, baseVersion: null })],
    ['add expense', (() => { const b = expenseBody(g.id, g.m.Asha!, [g.m.Bela!], 5n); return eve.put(`/v1/expenses/${b.id}`, b); })()],
    ['delete expense', eve.del(`/v1/expenses/${body.id}`)],
    ['restore', eve.post(`/v1/expenses/${body.id}/restore`)],
    ['transfers', eve.post('/v1/transfers', [expenseBody(g.id, g.m.Bela!, [g.m.Asha!], 5n, { kind: 'transfer', splitType: 'exact', inputs: [5n] })])],
    ['comment', eve.put(`/v1/comments/${uuidv7()}`, { expenseId: body.id, body: 'x' })],
    ['delete comment', eve.del(`/v1/comments/${comment}`)],
    ['note', eve.put(`/v1/notes/${note}`, { groupId: g.id, title: 'x', body: 'x', baseVersion: 1 })],
    ['delete note', eve.del(`/v1/notes/${note}`)],
    ['invite', eve.post(`/v1/groups/${g.id}/invites`)],
    ['cancel invite', eve.del(`/v1/invites/${invite}`)],
    ['leave', eve.post(`/v1/groups/${g.id}/leave`)],
    ['convert', eve.post(`/v1/groups/${g.id}/convert`, { currency: 'USD', rates: {}, baseVersion: 1 })],
    ['remind', eve.post('/v1/reminders', { groupId: g.id, memberId: g.m.Bela, message: 'pay' })],
    ['delete photo', eve.del(`/v1/attachments/${photo}`)],
    ['link photo', eve.post(`/v1/expenses/${body.id}/attachments`, { attachmentIds: [photo] })],
    ['delete repeat', eve.del(`/v1/recurring/${rule}`)],
    ['direct', eve.post('/v1/friends/direct', { memberId: g.m.Asha, groupId: uuidv7() })],
    ['import', (() => { const b = expenseBody(g.id, g.m.Asha!, [g.m.Bela!], 5n, { importKey: 'k' }); return eve.post(`/v1/groups/${g.id}/import`, { batchId: uuidv7(), expenses: [b] }); })()],
    ['rates', eve.post(`/v1/groups/${g.id}/rates`, { currency: 'USD', rate: '2', date: '2026-12-01', source: 'you' })],
    ['delete group', eve.del(`/v1/groups/${g.id}`)],
    ['restore group', eve.post(`/v1/groups/${g.id}/restore`)],
    ['copy group', eve.post(`/v1/groups/${g.id}/clone`, { id: uuidv7(), name: 'x' })],
    ['role', eve.put(`/v1/groups/${g.id}/members/${g.m.Bela}/role`, { role: 'read' })],
    ['category', eve.put(`/v1/groups/${g.id}/categories/${uuidv7()}`, { name: 'x', icon: 'gift', color: '#112233' })],
    ['reminders', eve.put(`/v1/groups/${g.id}/reminders`, { enabled: false })],
    ['public link', eve.post(`/v1/groups/${g.id}/public-link`)],
    ['public link off', eve.del(`/v1/groups/${g.id}/public-link`)],
    ['new live link', eve.post(`/v1/live-splits/${live}/link`)],
  ];
  for (const [name, call] of writes) expect([name, (await call).status]).toEqual([name, 404]);
  expect((await upload(eve.token, uuidv7(), `groupId=${g.id}`)).statusCode).toBe(404);
  expect((await eve.get('/v1/search?q=Dinner')).body.expenses).toEqual([]);
  expect((await eve.get('/v1/activity')).body.activity).toEqual([]);
  expect((await eve.get('/v1/overview')).body.groups).toEqual([]);
  // An outsider cannot copy a member of this group into their own.
  expect((await eve.put(`/v1/groups/${uuidv7()}`, groupBody({ myMemberId: uuidv7(), members: [{ id: uuidv7(), name: 'Asha', friendId: null, sourceMemberId: g.m.Asha }] }))).status).toBe(404);
});

it('lets read-only members look but not change', async () => {
  const [omar, ria] = [await ctx.signUp('Omar'), await ctx.signUp('Ria')];
  const g = await makeGroup(ctx, [omar, ria]);
  await setRole(ctx, g.m.Ria!, 'read');
  const body = expenseBody(g.id, g.m.Omar!, [g.m.Omar!, g.m.Ria!], 900n);
  await omar.put(`/v1/expenses/${body.id}`, body);
  expect((await ria.get(`/v1/groups/${g.id}/expenses`)).body.expenses).toHaveLength(1);
  expect((await ria.get(`/v1/expenses/${body.id}`)).status).toBe(200);
  const mine = expenseBody(g.id, g.m.Ria!, [g.m.Omar!], 100n);
  const tries = [
    ria.put(`/v1/expenses/${mine.id}`, mine), ria.del(`/v1/expenses/${body.id}`), ria.post(`/v1/expenses/${body.id}/restore`), ria.put(`/v1/groups/${g.id}`, groupBody({ baseVersion: 1 })),
    ria.post(`/v1/groups/${g.id}/invites`), ria.put(`/v1/comments/${uuidv7()}`, { expenseId: body.id, body: 'x' }), ria.put(`/v1/notes/${uuidv7()}`, { groupId: g.id, title: 'x', body: '', baseVersion: null }),
    ria.post('/v1/transfers', [expenseBody(g.id, g.m.Ria!, [g.m.Omar!], 5n, { kind: 'transfer' })]),
  ];
  for (const t of tries) expect((await t).status).toBe(403);
  expect((await upload(ria.token, uuidv7(), `groupId=${g.id}`)).statusCode).toBe(403);
});

describe('repeats and clashes', () => {
  it('does not duplicate a record that is sent again', async () => {
    const pat = await ctx.signUp('Pat');
    const g = await makeGroup(ctx, [pat], ['Quin']);
    const body = expenseBody(g.id, g.m.Pat!, [g.m.Pat!, g.m.Quin!], 10000n);
    const all = await Promise.all(Array.from({ length: 6 }, () => pat.put(`/v1/expenses/${body.id}`, body)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect((await pat.get(`/v1/groups/${g.id}/expenses`)).body.expenses).toHaveLength(1);
    expect(await ctx.db.select().from(activityLog).where(eq(activityLog.entityId, body.id))).toHaveLength(1);
    // The same edit sent twice counts once.
    const change = edit(all[0]!.body, { description: 'Lunch' });
    expect((await pat.put(`/v1/expenses/${body.id}`, change)).body.version).toBe(2);
    expect((await pat.put(`/v1/expenses/${body.id}`, change)).body.version).toBe(2);
    // Groups too.
    const again = await pat.put(`/v1/groups/${g.id}`, groupBody({ myMemberId: uuidv7() }));
    expect([again.status, again.body.members.length]).toEqual([200, 2]);
  });

  it('answers a stale edit with 409 and the current record', async () => {
    const [sam, tia] = [await ctx.signUp('Sam'), await ctx.signUp('Tia')];
    const g = await makeGroup(ctx, [sam, tia]);
    const body = expenseBody(g.id, g.m.Sam!, [g.m.Sam!, g.m.Tia!], 10000n);
    const first = (await sam.put(`/v1/expenses/${body.id}`, body)).body;
    expect((await sam.put(`/v1/expenses/${body.id}`, edit(first, { description: 'Sam wins' }))).status).toBe(200);
    const late = await tia.put(`/v1/expenses/${body.id}`, edit(first, { description: 'Tia is late' }));
    expect(late.status).toBe(409);
    expect(late.body.error).toMatchObject({ code: 'stale_version', details: { current: { description: 'Sam wins', version: 2 } } });
    expect((await tia.del(`/v1/expenses/${body.id}?version=1`)).status).toBe(409);
    expect((await sam.get(`/v1/expenses/${body.id}`)).body.description).toBe('Sam wins');
    const group = (await sam.get(`/v1/groups/${g.id}`)).body;
    expect((await sam.put(`/v1/groups/${g.id}`, groupBody({ name: 'A', baseVersion: group.version }))).status).toBe(200);
    expect((await tia.put(`/v1/groups/${g.id}`, groupBody({ name: 'B', baseVersion: group.version }))).status).toBe(409);
  });

  it('will not let one person overwrite another record by reusing its ID', async () => {
    const [uma, vik] = [await ctx.signUp('Uma'), await ctx.signUp('Vik')];
    const a = await makeGroup(ctx, [uma], ['X']);
    const b = await makeGroup(ctx, [vik], ['Y']);
    const body = expenseBody(a.id, a.m.Uma!, [a.m.X!], 100n);
    await uma.put(`/v1/expenses/${body.id}`, body);
    const steal = expenseBody(b.id, b.m.Vik!, [b.m.Y!], 100n, { id: body.id });
    expect((await vik.put(`/v1/expenses/${body.id}`, steal)).body.error.code).toBe('id_taken');
    expect((await vik.put(`/v1/expenses/${body.id}`, { ...steal, baseVersion: 1 })).status).toBe(404);
    const [row] = await ctx.db.select().from(expenses).where(eq(expenses.id, body.id));
    expect(row!.groupId).toBe(a.id);
    // Somebody from another group cannot be put in an expense.
    const mixed = expenseBody(b.id, b.m.Vik!, [a.m.Uma!], 100n);
    expect((await vik.put(`/v1/expenses/${mixed.id}`, mixed)).body.error.code).toBe('not_a_member');
  });
});

it('checks uploads by content and size', async () => {
  const wes = await ctx.signUp('Wes');
  const g = await makeGroup(ctx, [wes]);
  expect((await upload(wes.token, uuidv7(), `groupId=${g.id}`, Buffer.from('<script>alert(1)</script>'))).statusCode).toBe(415);
  expect((await upload(wes.token, uuidv7(), `groupId=${g.id}`, Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024)]))).statusCode).toBe(413);
  const id = uuidv7();
  expect((await upload(wes.token, id, `groupId=${g.id}`)).statusCode).toBe(200);
  const got = await ctx.app.inject({ url: `/v1/attachments/${id}`, headers: { authorization: `Bearer ${wes.token}` } });
  expect([got.headers['content-type'], got.headers['x-content-type-options'], got.rawPayload.equals(PNG)]).toEqual(['image/png', 'nosniff', true]);
});

it('refuses other sites', async () => {
  const headers = { origin: 'https://evil.example' };
  // A browser there may not read an answer, and a change is not even tried.
  expect((await ctx.app.inject({ url: '/v1/config', headers })).headers['access-control-allow-origin']).toBeUndefined();
  expect((await ctx.app.inject({ method: 'POST', url: '/v1/auth/refresh', headers })).statusCode).toBe(403);
});

it('lets people who can edit give the group a picture', async () => {
  const [ann, vic, eve] = [await ctx.signUp('Anya'), await ctx.signUp('Vihaan'), await ctx.signUp('Esha')];
  const g = await makeGroup(ctx, [ann, vic]);
  await setRole(ctx, g.m.Vihaan!, 'read');
  const picture = async () => (await vic.get(`/v1/groups/${g.id}`)).body.photoId;
  const [first, second, loose] = [uuidv7(), uuidv7(), uuidv7()];
  expect(await picture()).toBeNull();
  expect((await upload(eve.token, uuidv7(), `groupId=${g.id}&use=group`)).statusCode).toBe(404);
  expect((await upload(vic.token, uuidv7(), `groupId=${g.id}&use=group`)).statusCode).toBe(403);
  expect((await upload(ann.token, uuidv7(), `groupId=${g.id}&use=group&expenseId=${uuidv7()}`)).statusCode).toBe(422);
  expect(await picture()).toBeNull();
  for (const id of [first, first, second]) expect((await upload(ann.token, id, `groupId=${g.id}&use=group`)).statusCode).toBe(200);
  expect(await picture()).toBe(second);
  expect((await upload(ann.token, loose, `groupId=${g.id}`)).statusCode).toBe(200);
  expect(await picture()).toBe(second);
  expect((await vic.get(`/v1/attachments/${second}`)).status).toBe(200);

  await tidy(ctx.services, new Date(Date.now() + 4 * 86400_000));
  expect((await ctx.db.select().from(attachments).where(eq(attachments.groupId, g.id))).map((a) => a.id)).toEqual([second]);

  expect((await vic.del(`/v1/attachments/${second}`)).status).toBe(403);
  expect((await ann.del(`/v1/attachments/${second}`)).status).toBe(200);
  expect(await picture()).toBeNull();
  const said = await ctx.db.select().from(activityLog).where(eq(activityLog.groupId, g.id)).orderBy(activityLog.createdAt);
  expect(said.filter((a) => a.entityType === 'photo').map((a) => a.action)).toEqual(['created', 'updated', 'deleted']);
});
