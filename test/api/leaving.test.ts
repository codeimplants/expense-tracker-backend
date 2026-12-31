import { uuidv7 } from '@app/contract';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { groups, recurringRules } from '../../src/db/schema';
import { runDueRules } from '../../src/services/recurring';
import { sendReminders } from '../../src/services/jobs';
import { findWrongTotals } from '../../src/services/totals';
import { expenseBody, groupBody, makeGroup, setRole, setup, type Json, type Person } from './helpers';

const ctx = setup('leaving');
/** Two people share 900 and 300 with Cat, and 500 without them. */
async function start(names: [string, string]) {
  const [a, b] = [await ctx.signUp(names[0]), await ctx.signUp(names[1])];
  const g = await makeGroup(ctx, [a, b], ['Cat']);
  const [A, B, C] = [g.m[names[0]]!, g.m[names[1]]!, g.m.Cat!];
  const list = [expenseBody(g.id, A, [A, B, C], 900n), expenseBody(g.id, C, [A, B, C], 300n), expenseBody(g.id, A, [A, B], 500n)];
  for (const e of list) expect((await a.put(`/v1/expenses/${e.id}`, e)).status).toBe(200);
  return { a, b, g, A, B, C, list };
}
const read = async (p: Person, id: string): Promise<Json> => (await p.get(`/v1/groups/${id}`)).body;
const without = (group: Json, memberId: string, over: object = {}) => {
  const { id: _i, groupId: _g, userId: _u, role: _r, remindersEnabled: _e, version, ...m } = group.members.find((x: Json) => x.id === memberId);
  return { ...m, active: false, baseVersion: version, ...over };
};
const balances = (g: Json) => Object.fromEntries(g.balances.map((b: Json) => [b.memberId, Number(b.amountMinor)]));

describe('removing somebody who has records', () => {
  it('says how many there are, and keeps to the old rule when nobody was asked', async () => {
    const { a, g, C } = await start(['Amy', 'Bob']);
    const eve = await ctx.signUp('Eve');
    expect((await a.get(`/v1/groups/${g.id}/members/${C}/records`)).body).toEqual({ count: 2 });
    expect((await eve.get(`/v1/groups/${g.id}/members/${C}/records`)).status).toBe(404);
    expect((await a.put(`/v1/groups/${g.id}/members/${C}`, without(await read(a, g.id), C))).body.error.code).toBe('has_debts');
  });
  it('can keep them under their name, and what they owe can still be paid', async () => {
    const { a, g, A, C } = await start(['Ada', 'Ben']);
    const before = await read(a, g.id);
    expect((await a.put(`/v1/groups/${g.id}/members/${C}`, without(before, C, { records: 'keep' }))).body.active).toBe(false);
    const after = await read(a, g.id);
    expect(balances(after)).toEqual(balances(before));
    expect(after.expenseCount).toBe(3);
    expect(after.members.find((m: Json) => m.id === C)).toMatchObject({ name: 'Cat', active: false });
    const next = expenseBody(g.id, A, [A, C], 100n);
    expect((await a.put(`/v1/expenses/${next.id}`, next)).body.error.code).toBe('inactive_member');
    const pay = expenseBody(g.id, C, [A], 100n, { kind: 'transfer', splitType: 'exact', inputs: [100n] });
    expect((await a.post('/v1/transfers', [pay])).status).toBe(200);
    expect(balances(await read(a, g.id))[C] ?? 0).toBe(balances(before)[C]! + 100);
  });
  it('can delete them for the whole group, and each one can come back', async () => {
    const { a, b, g, A, B, C, list } = await start(['Ann', 'Bea']);
    const { version } = (await a.get(`/v1/expenses/${list[0]!.id}`)).body;
    expect((await a.put(`/v1/groups/${g.id}/members/${C}`, without(await read(a, g.id), C, { records: 'delete' }))).status).toBe(200);
    const after = await read(b, g.id);
    expect(balances(after)).toEqual({ [A]: 250, [B]: -250 });
    expect(after.expenseCount).toBe(1);
    expect((await b.get(`/v1/groups/${g.id}/expenses`)).body.expenses.map((e: Json) => e.id)).toEqual([list[2]!.id]);
    expect((await a.get(`/v1/expenses/${list[0]!.id}`)).body).toMatchObject({ version: version + 1 });
    expect((await a.get(`/v1/activity?groupId=${g.id}`)).body.activity.filter((x: Json) => x.action === 'deleted' && x.canRestore)).toHaveLength(2);
    expect((await a.post(`/v1/expenses/${list[0]!.id}/restore`)).body.deletedAt).toBeNull();
    expect(balances(await read(a, g.id))[C]).toBe(-300);
    expect(await findWrongTotals(ctx.db, null)).toEqual([]);
  });
  it('is not for people who can only read, and does not change anything when it is refused', async () => {
    const { a, b, g, B, C } = await start(['Abe', 'Bix']);
    await setRole(ctx, B, 'read');
    const now = await read(a, g.id);
    expect((await b.put(`/v1/groups/${g.id}/members/${C}`, without(now, C, { records: 'delete' }))).status).toBe(403);
    expect((await a.put(`/v1/groups/${g.id}/members/${C}`, without(now, C, { records: 'delete', baseVersion: 99 }))).status).toBe(409);
    expect((await read(a, g.id)).expenseCount).toBe(3);
  });
  it('lets the group be edited when its usual split had them in it', async () => {
    const { a, g, A, C } = await start(['Ari', 'Bly']);
    const defaultSplit = { splitType: 'shares', people: [{ memberId: A, inputValue: '1000' }, { memberId: C, inputValue: '1000' }] };
    const saved = (await a.put(`/v1/groups/${g.id}`, groupBody({ defaultSplit, baseVersion: 1 }))).body;
    expect(saved.defaultSplit).not.toBeNull();
    await a.put(`/v1/groups/${g.id}/members/${C}`, without(saved, C, { records: 'keep' }));
    const renamed = await a.put(`/v1/groups/${g.id}`, groupBody({ name: 'New', defaultSplit, baseVersion: saved.version }));
    expect([renamed.body.name, renamed.body.defaultSplit]).toEqual(['New', null]);
  });
});

describe('the archive', () => {
  it('belongs to each person', async () => {
    const { a, b, g, B } = await start(['Ali', 'Bob2']);
    await setRole(ctx, B, 'read');
    const { version } = await read(a, g.id);
    expect((await b.put(`/v1/groups/${g.id}/archive`, { archived: true })).status).toBe(200);
    const [mine, theirs] = [await read(a, g.id), await read(b, g.id)];
    expect([mine.archivedAt, theirs.archivedAt !== null, mine.version]).toEqual([null, true, version]);
    expect(JSON.stringify(mine)).not.toContain(theirs.archivedAt);
    // An app from before this sends its own state along with an edit.
    expect((await a.put(`/v1/groups/${g.id}`, groupBody({ archived: true, baseVersion: version }))).body.archivedAt).not.toBeNull();
    await b.put(`/v1/groups/${g.id}/archive`, { archived: false });
    expect([(await read(a, g.id)).archivedAt !== null, (await read(b, g.id)).archivedAt]).toEqual([true, null]);
    const { archived: _a, ...edit } = groupBody({ name: 'Still away', baseVersion: version + 1 }) as Json;
    expect((await a.put(`/v1/groups/${g.id}`, edit)).body.archivedAt).not.toBeNull();
    const eve = await ctx.signUp('Eve2');
    expect((await eve.put(`/v1/groups/${g.id}/archive`, { archived: true })).status).toBe(404);
  });
  it('stops reminders for that person, and repeating expenses once everyone has put the group away', async () => {
    const { a, b, g, A, B, list } = await start(['Asa', 'Bud']);
    const rule = uuidv7();
    const { id: _i, groupId: _g, baseVersion: _b, occurredOn: _o, ...template } = expenseBody(g.id, A, [A, B], 100n);
    expect((await a.put(`/v1/recurring/${rule}`, { groupId: g.id, frequency: 'monthly', startOn: '2099-01-05', timezone: 'Asia/Kolkata', active: true, template, baseVersion: null })).status).toBe(200);
    const made = async () => (await ctx.db.select().from(recurringRules).where(eq(recurringRules.id, rule)))[0]!.createdCount;
    await b.put(`/v1/groups/${g.id}/archive`, { archived: true });
    await sendReminders(ctx.services, new Date('2026-12-28T06:00:00Z'));
    expect((await b.get('/v1/notifications')).body.notifications.filter((n: Json) => n.kind === 'reminder')).toEqual([]);
    await b.put(`/v1/groups/${g.id}/archive`, { archived: false });
    await sendReminders(ctx.services, new Date('2026-12-28T06:00:00Z'));
    expect((await b.get('/v1/notifications')).body.notifications.filter((n: Json) => n.kind === 'reminder')).toHaveLength(1);

    for (const p of [a, b]) await p.put(`/v1/groups/${g.id}/archive`, { archived: true });
    await runDueRules(ctx.db, ctx.services.rates, new Date('2099-01-06T06:00:00Z'), rule);
    expect(await made()).toBe(0);
    await b.put(`/v1/groups/${g.id}/archive`, { archived: false });
    await runDueRules(ctx.db, ctx.services.rates, new Date('2099-01-06T06:00:00Z'), rule);
    expect(await made()).toBe(1);
    expect(list).toHaveLength(3);
    expect((await ctx.db.select().from(groups).where(eq(groups.id, g.id)))[0]!.archivedAt).toBeNull();
  });
});
