import { checkDefaultSplit, groupSnapshot, LIMITS, ROLES, uuidv7, zClone, zConvert, zCurrency, zSaveCategory, zSaveGroup, zSaveMember, type DefaultSplit } from '@app/contract';
import { and, asc, count, desc, eq, gt, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Actor, Services } from '../context';
import type { Reader, Tx } from '../db';
import { categories, expenses, friends, groups, members, users } from '../db/schema';
import { ApiError, idTaken, invalid, notFound, stale } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log, notify, plain } from '../services/activity';
import { countRecords, deleteRecords, recount } from '../services/expenses';
import { groupFor, groupsFor, memberRecord, usesRates } from '../services/groups';
import { takeOver } from '../services/merging';
import { hashToken, newJoinCode, newToken } from '../services/tokens';
import { hasBalance } from '../services/totals';
import { params } from './util';

type Source = { friendId: string | null; sourceMemberId?: string | null | undefined };
/** Where a new member comes from: a name, one of your friends, or someone you already share a group with. */
export async function newMemberValues(tx: Tx, actor: Actor, input: Source) {
  if (input.friendId) {
    const [f] = await tx.select().from(friends).where(and(eq(friends.id, input.friendId), eq(friends.ownerUserId, actor.id)));
    if (!f) throw notFound('That friend');
    return { friendId: f.id, userId: f.userId, email: f.email, phone: f.phone, upiId: f.upiId };
  }
  if (input.sourceMemberId) {
    const [m] = await tx.select().from(members).where(and(eq(members.id, input.sourceMemberId), isNotNull(members.userId)));
    if (!m) throw notFound('That person');
    await groupAccess(tx, m.groupId, actor.id, 'read');
    return { friendId: null, userId: m.userId, email: null, phone: null, upiId: null };
  }
  return { friendId: null, userId: null, email: null, phone: null, upiId: null };
}

const archive = (tx: Reader, memberId: string, on: boolean) => tx.update(members).set({ archivedAt: on ? new Date() : null }).where(eq(members.id, memberId));

export async function groupRoutes(app: FastifyInstance, { db, bus, rates, config }: Services) {
  app.get('/v1/overview', async (req) => {
    const [list, people] = await Promise.all([
      groupsFor(db, req.actor.id),
      db.select({
        id: friends.id, name: friends.name, email: friends.email, phone: friends.phone, upiId: friends.upiId, userId: friends.userId, directGroupId: friends.directGroupId, version: friends.version,
      }).from(friends).where(eq(friends.ownerUserId, req.actor.id)).orderBy(asc(friends.name)),
    ]);
    return { groups: list, friends: people };
  });
  app.get('/v1/groups/:id', (req) => groupFor(db, req.actor.id, params(req, 'id').id));

  app.put('/v1/groups/:id', async (req) => {
    const { id } = params(req, 'id');
    const body = zSaveGroup.parse(req.body);
    const { actor } = req;
    const result = await db.transaction(async (tx) => {
      if (body.baseVersion === null) {
        const [taken] = await tx.select().from(groups).where(eq(groups.id, id));
        if (taken) {
          if (taken.createdBy !== actor.id) throw idTaken();
          return groupFor(tx, actor.id, id);
        }
        if (!body.myMemberId) throw invalid('The group needs your member ID.');
        const [me] = await tx.select({ timezone: users.timezone }).from(users).where(eq(users.id, actor.id));
        const people = [{ id: body.myMemberId, groupId: id, userId: actor.id, name: actor.name, role: 'owner' as const, createdAt: new Date() }] as (typeof members.$inferInsert)[];
        const linked = new Set([actor.id]);
        for (const [i, m] of (body.members ?? []).entries()) {
          const from = await newMemberValues(tx, actor, m);
          if (from.userId && linked.has(from.userId)) continue;
          if (from.userId) linked.add(from.userId);
          people.push({ id: m.id, groupId: id, name: m.name, ...from, createdAt: new Date(Date.now() + i + 1) });
        }
        checkDefaultSplit(body.defaultSplit, new Set(people.map((p) => p.id)));
        await tx.insert(groups).values({
          id, name: body.name, type: body.type, currency: body.currency, color: body.color, simplifyDebts: body.simplifyDebts, defaultSplit: plain(body.defaultSplit), timezone: body.timezone ?? me!.timezone, createdBy: actor.id, joinCode: newJoinCode(),
        });
        await tx.insert(members).values(people);
        const after = await groupFor(tx, actor.id, id);
        await log(tx, { groupId: id, actor, action: 'created', entityType: 'group', entityId: id, after: groupSnapshot(after) });
        return after;
      }
      await groupForWrite(tx, id, actor.id);
      const before = await groupFor(tx, actor.id, id);
      if (before.version !== body.baseVersion) throw stale(before);
      const isNewCurrency = before.currency !== body.currency;
      if (isNewCurrency && (await usesRates(tx, id))) {
        throw new ApiError(409, 'rates_in_use', 'Some expenses use a rate for the current currency. Use “Convert currency” to change it.');
      }
      // The app sends the saved split back as it was. Without somebody who left since, it means nothing any more.
      const gone = new Set(before.members.filter((m) => !m.active).map((m) => m.id));
      const defaultSplit = body.defaultSplit?.people.some((p) => gone.has(p.memberId)) ? null : body.defaultSplit;
      checkDefaultSplit(defaultSplit, new Set(before.members.map((m) => m.id)));
      await tx.update(groups).set({
        name: body.name, type: body.type, currency: body.currency, color: body.color, simplifyDebts: body.simplifyDebts,
        defaultSplit: plain(defaultSplit), updatedAt: new Date(), version: before.version + 1,
      }).where(eq(groups.id, id));
      if (body.archived !== undefined && body.archived !== (before.archivedAt !== null)) await archive(tx, before.myMemberId, body.archived);
      const after = await groupFor(tx, actor.id, id);
      await log(tx, { groupId: id, actor, action: 'updated', entityType: 'group', entityId: id, before: groupSnapshot(before), after: groupSnapshot(after) });
      return after;
    });
    bus.group(id);
    return result;
  });

  /** Only an admin can delete a group. It can be brought back for 90 days. Then `eraseGroups` removes it for good. */
  app.delete('/v1/groups/:id', async (req) => {
    const { id } = params(req, 'id');
    await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, req.actor.id, 'owner');
      if (group.hidden) throw invalid('This balance is between you and a friend, so there is no group to delete.');
      await tx.update(groups).set({ deletedAt: new Date(), version: group.version + 1 }).where(eq(groups.id, id));
      await log(tx, { groupId: id, actor: req.actor, action: 'deleted', entityType: 'group', entityId: id, before: { name: group.name } });
    });
    bus.group(id);
    return { ok: true };
  });
  const owned = (userId: string) => and(eq(members.userId, userId), eq(members.active, true), eq(members.role, 'owner'), gt(groups.deletedAt, new Date(Date.now() - LIMITS.restoreDays * 86400_000)));
  app.get('/v1/groups/deleted', (req) => db.select({ id: groups.id, name: groups.name, deletedAt: groups.deletedAt }).from(groups).innerJoin(members, eq(members.groupId, groups.id)).where(owned(req.actor.id)).orderBy(desc(groups.deletedAt)).limit(50));
  app.post('/v1/groups/:id/restore', async (req) => {
    const { id } = params(req, 'id');
    await db.transaction(async (tx) => {
      const [g] = await tx.select({ id: groups.id }).from(groups).innerJoin(members, eq(members.groupId, groups.id)).where(and(eq(groups.id, id), owned(req.actor.id))).for('update', { of: groups });
      if (!g) throw notFound('That group');
      await tx.update(groups).set({ deletedAt: null, updatedAt: new Date(), version: sql`${groups.version} + 1` }).where(eq(groups.id, id));
      await log(tx, { groupId: id, actor: req.actor, action: 'restored', entityType: 'group', entityId: id });
    });
    bus.group(id);
    return groupFor(db, req.actor.id, id);
  });

  /** A new group with the same people and settings, and no expenses. People with accounts are in it at once. */
  app.post('/v1/groups/:id/clone', async (req) => {
    const { id } = params(req, 'id');
    const body = zClone.parse(req.body);
    const { actor } = req;
    await db.transaction(async (tx) => {
      const { group } = await groupAccess(tx, id, actor.id, 'read');
      if (group.hidden) throw invalid('This balance is between two people, so there is no group to copy.');
      const [taken] = await tx.select().from(groups).where(eq(groups.id, body.id));
      if (taken) {
        if (taken.createdBy !== actor.id) throw idTaken();
        return;
      }
      const people = await tx.select().from(members).where(and(eq(members.groupId, id), eq(members.active, true))).orderBy(asc(members.createdAt), asc(members.id));
      const mine = new Set((await tx.select({ id: friends.id }).from(friends).where(eq(friends.ownerUserId, actor.id))).map((f) => f.id));
      const ids = new Map(people.map((p) => [p.id, uuidv7()]));
      const split = group.defaultSplit as DefaultSplit | null;
      const keepSplit = split?.people.every((p) => ids.has(p.memberId));
      await tx.insert(groups).values({
        id: body.id, name: body.name, type: group.type, currency: group.currency, color: group.color, timezone: group.timezone, simplifyDebts: group.simplifyDebts, createdBy: actor.id, joinCode: newJoinCode(),
        defaultSplit: split && keepSplit ? { ...split, people: split.people.map((p) => ({ ...p, memberId: ids.get(p.memberId)! })) } : null,
      });
      await tx.insert(members).values(people.map((p, i) => ({
        id: ids.get(p.id)!, groupId: body.id, userId: p.userId, friendId: p.friendId && mine.has(p.friendId) ? p.friendId : null, name: p.name, email: p.email, phone: p.phone, upiId: p.upiId, defaultWeight: p.defaultWeight,
        role: p.userId === actor.id ? 'owner' as const : p.role === 'read' ? 'read' as const : 'write' as const, createdAt: new Date(Date.now() + i),
      })));
      const own = await tx.select().from(categories).where(and(eq(categories.groupId, id), isNull(categories.deletedAt)));
      if (own.length) await tx.insert(categories).values(own.map((c) => ({ ...c, id: uuidv7(), groupId: body.id })));
      await log(tx, { groupId: body.id, actor, action: 'created', entityType: 'group', entityId: body.id, after: { name: body.name, copiedFrom: group.name } });
    });
    bus.group(body.id);
    return groupFor(db, actor.id, body.id);
  });

  // ---- People ----
  app.put('/v1/groups/:id/members/:memberId', async (req) => {
    const { id, memberId } = params(req, 'id', 'memberId');
    const body = zSaveMember.parse(req.body);
    const { actor } = req;
    const result = await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, actor.id);
      const [row] = await tx.select().from(members).where(eq(members.id, memberId));
      if (body.baseVersion === null) {
        if (row) {
          if (row.groupId !== id) throw idTaken();
          return memberRecord(row);
        }
        if (group.hidden) throw invalid('This balance is between two people. Create a group to add more.');
        const all = await tx.select().from(members).where(eq(members.groupId, id));
        if (all.length >= LIMITS.groupMembers) throw invalid(`A group can have up to ${LIMITS.groupMembers} people.`);
        const from = await newMemberValues(tx, actor, body);
        const back = from.userId ? all.find((m) => m.userId === from.userId) : undefined;
        if (back?.active) throw new ApiError(409, 'already_member', `${back.name} is already in this group.`);
        if (back) {
          const [again] = await tx.update(members).set({ active: true, archivedAt: null, version: back.version + 1, updatedAt: new Date() }).where(eq(members.id, back.id)).returning();
          await log(tx, { groupId: id, actor, action: 'created', entityType: 'member', entityId: back.id, after: { name: back.name } });
          return memberRecord(again!);
        }
        const [added] = await tx.insert(members).values({
          id: memberId, groupId: id, name: body.name, defaultWeight: body.defaultWeight, ...from,
          email: body.email ?? from.email, phone: body.phone ?? from.phone, upiId: body.upiId ?? from.upiId,
        }).returning();
        await log(tx, { groupId: id, actor, action: 'created', entityType: 'member', entityId: memberId, after: { name: body.name } });
        return memberRecord(added!);
      }
      if (!row || row.groupId !== id) throw notFound('That person');
      if (row.version !== body.baseVersion) throw stale(memberRecord(row));
      if (row.userId && row.userId !== actor.id && row.name !== body.name) throw invalid(`${row.name} has an account, so only they can change their name.`);
      if (row.active && !body.active) {
        if (group.hidden) throw invalid('This balance is between two people, so nobody can be removed.');
        if (row.userId === actor.id) throw invalid('Use “Leave group” to remove yourself.');
        if (row.role === 'owner') throw invalid(`${row.name} is an admin. Take that away first, then remove them.`);
        // Older versions of the app do not ask what to do with the records.
        if (body.records === 'delete') await deleteRecords(tx, actor, id, memberId);
        else if (!body.records && (await hasBalance(tx, id, memberId))) throw new ApiError(409, 'has_debts', `${row.name} still has a balance in this group. Settle up first.`);
      }
      const [saved] = await tx.update(members).set({
        name: body.name, email: body.email, phone: body.phone, upiId: body.upiId, defaultWeight: body.defaultWeight, active: body.active,
        updatedAt: new Date(), version: row.version + 1,
      }).where(eq(members.id, memberId)).returning();
      const view = (m: typeof row) => ({ name: m.name, email: m.email, phone: m.phone, upiId: m.upiId });
      await log(tx, { groupId: id, actor, action: row.active && !body.active ? 'removed' : 'updated', entityType: 'member', entityId: memberId, before: view(row), after: view(saved!) });
      return memberRecord(saved!);
    });
    bus.group(id);
    return result;
  });

  /** How many expenses and payments somebody is in, to ask what should happen to them before that person is removed. */
  app.get('/v1/groups/:id/members/:memberId/records', async (req) => {
    const { id, memberId } = params(req, 'id', 'memberId');
    await groupAccess(db, id, req.actor.id, 'read');
    return { count: await countRecords(db, id, memberId) };
  });

  /** “This is me”: a person without an account, such as a name from an import, becomes the one who asks. */
  app.post('/v1/groups/:id/members/:memberId/take-over', async (req) => {
    const { id, memberId } = params(req, 'id', 'memberId');
    await db.transaction((tx) => takeOver(tx, req.actor, id, memberId));
    bus.group(id);
    return groupFor(db, req.actor.id, id);
  });

  /** Admins decide who can do what, and can make others admins too. A group always keeps at least one. */
  app.put('/v1/groups/:id/members/:memberId/role', async (req) => {
    const { id, memberId } = params(req, 'id', 'memberId');
    const { role } = z.object({ role: z.enum(ROLES) }).parse(req.body);
    await db.transaction(async (tx) => {
      const { group, member: me } = await groupForWrite(tx, id, req.actor.id, 'owner');
      if (group.hidden) throw invalid('You share this balance equally, so there are no roles.');
      const [row] = await tx.select().from(members).where(and(eq(members.id, memberId), eq(members.groupId, id), eq(members.active, true)));
      if (!row) throw notFound('That person');
      if (row.role === role) return;
      if (role === 'owner' && !row.userId) throw invalid(`${row.name} needs an account before they can be an admin.`);
      if (row.role === 'owner') {
        // Otherwise a new admin could take the group away from the person who made it.
        if (row.id !== me.id && row.userId === group.createdBy) throw invalid(`${row.name} started this group, so only they can change this.`);
        const [left] = await tx.select({ n: count() }).from(members).where(and(eq(members.groupId, id), eq(members.active, true), eq(members.role, 'owner'), isNotNull(members.userId), ne(members.id, row.id)));
        if (!left!.n) throw invalid('Make someone else an admin first.');
      }
      await tx.update(members).set({ role, version: row.version + 1, updatedAt: new Date() }).where(eq(members.id, row.id));
      await log(tx, { groupId: id, actor: req.actor, action: 'role_changed', entityType: 'member', entityId: row.id, before: { name: row.name, role: row.role }, after: { name: row.name, role } });
      if (role === 'owner' && row.userId) await notify(tx, [row.userId], { kind: 'admin', title: 'You’re an admin now', body: `${req.actor.name} made you an admin of ${group.name}.`, groupId: id, entityType: 'group', entityId: id });
    });
    bus.group(id);
    return groupFor(db, req.actor.id, id);
  });
  /** Each person chooses for themselves whether weekly reminders reach them. */
  app.put('/v1/groups/:id/reminders', async (req) => {
    const { id } = params(req, 'id');
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const { member } = await groupAccess(db, id, req.actor.id, 'read');
    await db.update(members).set({ remindersEnabled: enabled, version: sql`${members.version} + 1` }).where(eq(members.id, member.id));
    bus.user(req.actor.id);
    return { ok: true };
  });

  /** Puts the group in your own archive, or takes it out. The others in it notice nothing. */
  app.put('/v1/groups/:id/archive', async (req) => {
    const { id } = params(req, 'id');
    const { archived } = z.object({ archived: z.boolean() }).parse(req.body);
    const { group, member } = await groupAccess(db, id, req.actor.id, 'read');
    if (group.hidden) throw invalid('This balance is between you and a friend, so there is no group to archive.');
    if (archived !== (member.archivedAt !== null)) await archive(db, member.id, archived);
    bus.user(req.actor.id);
    return { ok: true };
  });

  app.post('/v1/groups/:id/leave', async (req) => {
    const { id } = params(req, 'id');
    const { actor } = req;
    await db.transaction(async (tx) => {
      const { group, member } = await groupForWrite(tx, id, actor.id, 'read');
      if (group.hidden) throw invalid('This balance is between you and a friend, so there is no group to leave.');
      if (await hasBalance(tx, id, member.id)) throw new ApiError(409, 'has_debts', 'You still have a balance in this group. Settle up, then leave.');
      await tx.update(members).set({ active: false, role: 'write', updatedAt: new Date(), version: member.version + 1 }).where(eq(members.id, member.id));
      const others = await tx.select().from(members)
        .where(and(eq(members.groupId, id), eq(members.active, true), isNotNull(members.userId), ne(members.id, member.id))).orderBy(asc(members.createdAt));
      if (others.length && !others.some((o) => o.role === 'owner')) {
        const heir = others.find((o) => o.role === 'write') ?? others[0]!;
        await tx.update(members).set({ role: 'owner', version: heir.version + 1 }).where(eq(members.id, heir.id));
      }
      await log(tx, { groupId: id, actor, action: 'left', entityType: 'member', entityId: member.id, before: { name: member.name } });
    });
    bus.group(id);
    bus.user(actor.id);
    return { ok: true };
  });

  // ---- The group's own categories ----
  app.put('/v1/groups/:id/categories/:categoryId', async (req) => {
    const { id, categoryId } = params(req, 'id', 'categoryId');
    const body = zSaveCategory.parse(req.body);
    await db.transaction(async (tx) => {
      await groupForWrite(tx, id, req.actor.id);
      const [row] = await tx.select().from(categories).where(eq(categories.id, categoryId));
      if (row && row.groupId !== id) throw idTaken();
      if (!row) {
        const [n] = await tx.select({ n: count() }).from(categories).where(and(eq(categories.groupId, id), isNull(categories.deletedAt)));
        if (n!.n >= 40) throw invalid('A group can have up to 40 categories of its own.');
        await tx.insert(categories).values({ id: categoryId, groupId: id, key: 'custom', ...body });
      } else await tx.update(categories).set({ ...body, deletedAt: null }).where(eq(categories.id, categoryId));
      await log(tx, { groupId: id, actor: req.actor, action: row ? 'updated' : 'created', entityType: 'category', entityId: categoryId, ...(row ? { before: { name: row.name } } : {}), after: { name: body.name } });
    });
    bus.group(id);
    return { id: categoryId, key: 'custom', ...body };
  });
  /** Expenses that used it move to "Something else". */
  app.delete('/v1/groups/:id/categories/:categoryId', async (req) => {
    const { id, categoryId } = params(req, 'id', 'categoryId');
    await db.transaction(async (tx) => {
      await groupForWrite(tx, id, req.actor.id);
      const [row] = await tx.update(categories).set({ deletedAt: new Date() }).where(and(eq(categories.id, categoryId), eq(categories.groupId, id), isNull(categories.deletedAt))).returning();
      if (!row) return;
      await tx.update(expenses).set({ categoryId: null }).where(and(eq(expenses.groupId, id), eq(expenses.categoryId, categoryId)));
      await log(tx, { groupId: id, actor: req.actor, action: 'deleted', entityType: 'category', entityId: categoryId, before: { name: row.name } });
    });
    bus.group(id);
    return { ok: true };
  });

  // ---- The public, view-only page ----
  /** Makes a new link and stops the old one. The link is shown once: only its hash is kept. */
  app.post('/v1/groups/:id/public-link', async (req) => {
    const { id } = params(req, 'id');
    const secret = newToken();
    await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, req.actor.id, 'owner');
      if (group.hidden) throw invalid('A balance between two people cannot be made public.');
      await tx.update(groups).set({ publicTokenHash: hashToken(secret), version: group.version + 1 }).where(eq(groups.id, id));
      await log(tx, { groupId: id, actor: req.actor, action: 'published', entityType: 'group', entityId: id });
    });
    bus.group(id);
    return { url: `${config.apiUrl}/p/${secret}` };
  });
  app.delete('/v1/groups/:id/public-link', async (req) => {
    const { id } = params(req, 'id');
    await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, req.actor.id, 'owner');
      if (!group.publicTokenHash) return;
      await tx.update(groups).set({ publicTokenHash: null, version: group.version + 1 }).where(eq(groups.id, id));
      await log(tx, { groupId: id, actor: req.actor, action: 'unpublished', entityType: 'group', entityId: id });
    });
    bus.group(id);
    return { ok: true };
  });

  // ---- Converting a whole group to one currency ----
  app.get('/v1/groups/:id/convert-preview', async (req) => {
    const { id } = params(req, 'id');
    const { currency } = z.object({ currency: zCurrency }).parse(req.query);
    await groupAccess(db, id, req.actor.id, 'write');
    const totals = await db.select({ currency: expenses.currency, count: sql<number>`count(*)::int`, totalMinor: sql<string>`sum(${expenses.amountMinor})::text` }).from(expenses)
      .where(and(eq(expenses.groupId, id), isNull(expenses.deletedAt), ne(expenses.currency, currency))).groupBy(expenses.currency).orderBy(expenses.currency);
    const rows = [];
    for (const t of totals) {
      const r = await rates.get(t.currency, currency);
      rows.push({ ...t, rate: r?.rate ?? null, rateDate: r?.date ?? null, rateSource: r?.source ?? null });
    }
    return { currency, rows };
  });

  app.post('/v1/groups/:id/convert', async (req) => {
    const { id } = params(req, 'id');
    const body = z.union([zConvert, z.object({ keepSeparate: z.literal(true), baseVersion: z.number() })]).parse(req.body);
    const { actor } = req;
    const result = await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, actor.id);
      const before = await groupFor(tx, actor.id, id);
      if (group.version !== body.baseVersion) throw stale(before);
      const target = 'currency' in body ? body.currency : group.currency;
      await recount(tx, actor, id, target, (e) => {
        const r = 'rates' in body && e.currency !== target ? body.rates[e.currency] : undefined;
        // A deleted expense keeps no rate, so it cannot come back at the wrong one.
        if ('rates' in body && e.currency !== target && !r && !e.deletedAt) throw new ApiError(422, 'missing_rate', `Enter a rate for ${e.currency}.`);
        return { rate: r?.rate ?? null, rateDate: r?.date ?? null, rateSource: r?.source ?? null };
      });
      await tx.update(groups).set({ currency: target, updatedAt: new Date(), version: group.version + 1 }).where(eq(groups.id, id));
      const after = await groupFor(tx, actor.id, id);
      await log(tx, {
        groupId: id, actor, action: 'rates' in body ? 'converted' : 'unconverted', entityType: 'group', entityId: id,
        before: groupSnapshot(before), after: { ...groupSnapshot(after), rates: 'rates' in body ? body.rates : {} },
      });
      return after;
    });
    bus.group(id);
    return result;
  });

  app.get('/v1/rates', async (req) => {
    const { from, to } = z.object({ from: zCurrency, to: zCurrency }).parse(req.query);
    return { rate: await rates.get(from, to) };
  });
}
