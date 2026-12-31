import { APP_NAME, uuidv7, zId, zReminder, zSaveFriend, zSaveNote } from '@app/contract';
import { friends, groupNotes, groups, members, users } from '../db/schema';
import { formatMoney } from '@app/money';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import { ApiError, invalid, notFound, stale } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log, notify } from '../services/activity';
import { groupFor } from '../services/groups';
import { params, zVersionQuery } from './util';

export async function peopleRoutes(app: FastifyInstance, { db, bus, mailer, config }: Services) {
  app.put('/v1/friends/:id', async (req) => {
    const { id } = params(req, 'id');
    const body = zSaveFriend.parse(req.body);
    const { actor } = req;
    const details = { name: body.name, email: body.email, phone: body.phone, upiId: body.upiId };
    const { friend, touched } = await db.transaction(async (tx) => {
      const [row] = await tx.select().from(friends).where(eq(friends.id, id)).for('update');
      if (row && row.ownerUserId !== actor.id) throw new ApiError(409, 'id_taken', 'That ID is already in use.');
      if (body.baseVersion === null) {
        if (row) return { friend: row, touched: [] };
        const groupId = body.directGroupId ?? uuidv7();
        const [taken] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId));
        if (taken) throw new ApiError(409, 'id_taken', 'That ID is already in use.');
        await tx.insert(groups).values({ id: groupId, name: body.name, type: 'other', currency: body.currency ?? 'INR', color: '#4F46E5', hidden: true, createdBy: actor.id });
        const [made] = await tx.insert(friends).values({ id, ownerUserId: actor.id, ...details, directGroupId: groupId }).returning();
        await tx.insert(members).values([
          { id: body.myMemberId ?? uuidv7(), groupId, userId: actor.id, name: actor.name, role: 'owner' as const },
          { id: body.memberId ?? uuidv7(), groupId, friendId: id, ...details },
        ]);
        await log(tx, { groupId, actor, action: 'created', entityType: 'friend', entityId: id, after: { name: body.name } });
        return { friend: made!, touched: [groupId] };
      }
      if (!row) throw notFound('That friend');
      if (row.version !== body.baseVersion) throw stale(row);
      const [saved] = await tx.update(friends).set({ ...details, updatedAt: new Date(), version: row.version + 1 }).where(eq(friends.id, id)).returning();
      const places = await tx.select().from(members).where(and(eq(members.friendId, id), isNull(members.userId)));
      if (places.length) await tx.update(members).set({ ...details, updatedAt: new Date(), version: sql`${members.version} + 1` }).where(and(eq(members.friendId, id), isNull(members.userId)));
      await log(tx, ...places.map((m) => ({ groupId: m.groupId, actor, action: 'updated', entityType: 'member', entityId: m.id, before: { name: m.name }, after: { name: body.name } })));
      return { friend: saved!, touched: places.map((m) => m.groupId) };
    });
    touched.forEach((g) => bus.group(g));
    const { ownerUserId: _o, createdAt: _c, updatedAt: _u, ...out } = friend;
    return out;
  });

  /** Puts expenses with someone from a shared group in a two-person group of their own. */
  app.post('/v1/friends/direct', async (req) => {
    const { memberId, groupId } = z.object({ memberId: zId, groupId: zId }).parse(req.body);
    const { actor } = req;
    const id = await db.transaction(async (tx) => {
      const [m] = await tx.select().from(members).where(eq(members.id, memberId));
      if (!m || !m.userId || m.userId === actor.id) throw notFound('That person');
      const { group } = await groupAccess(tx, m.groupId, actor.id, 'read');
      // Two people asking at the same moment must not end up with two balances.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${[actor.id, m.userId].sort().join()}))`);
      const { rows: [existing] } = await tx.execute<{ id: string }>(sql`select g.id from groups g join members a on a.group_id = g.id and a.user_id = ${actor.id} and a.active
        join members b on b.group_id = g.id and b.user_id = ${m.userId} where g.hidden and g.deleted_at is null limit 1`);
      if (existing) return existing.id;
      const [taken] = await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId));
      if (taken) throw new ApiError(409, 'id_taken', 'That ID is already in use.');
      await tx.insert(groups).values({ id: groupId, name: `${actor.name} and ${m.name}`, type: 'other', currency: group.currency, color: '#4F46E5', hidden: true, createdBy: actor.id });
      await tx.insert(members).values([
        { id: uuidv7(), groupId, userId: actor.id, name: actor.name, role: 'owner' as const },
        { id: uuidv7(), groupId, userId: m.userId, name: m.name, role: 'write' as const },
      ]);
      await tx.update(friends).set({ directGroupId: groupId }).where(and(eq(friends.ownerUserId, actor.id), eq(friends.userId, m.userId), isNull(friends.directGroupId)));
      await log(tx, { groupId, actor, action: 'created', entityType: 'friend', entityId: groupId, after: { name: m.name } });
      return groupId;
    });
    bus.group(id);
    return groupFor(db, actor.id, id);
  });

  /** After a friend has joined through one invite, their owner may open the other shared groups to them. */
  app.post('/v1/friends/:id/connect', async (req) => {
    const { id } = params(req, 'id');
    const { actor } = req;
    const touched = await db.transaction(async (tx) => {
      const [f] = await tx.select().from(friends).where(and(eq(friends.id, id), eq(friends.ownerUserId, actor.id)));
      if (!f) throw notFound('That friend');
      if (!f.userId) throw invalid(`${f.name} has not joined yet.`);
      const out: string[] = [];
      for (const m of await tx.select().from(members).where(and(eq(members.friendId, id), isNull(members.userId), eq(members.active, true)))) {
        await groupForWrite(tx, m.groupId, actor.id);
        const [already] = await tx.select().from(members).where(and(eq(members.groupId, m.groupId), eq(members.userId, f.userId)));
        if (already) continue;
        await tx.update(members).set({ userId: f.userId, updatedAt: new Date(), version: m.version + 1 }).where(eq(members.id, m.id));
        await log(tx, { groupId: m.groupId, actor, action: 'claimed', entityType: 'member', entityId: m.id, after: { name: m.name } });
        out.push(m.groupId);
      }
      if (out.length) await notify(tx, [f.userId], { kind: 'joined', title: `${actor.name} shared more with you`, body: `You can now see ${out.length === 1 ? 'one more balance' : `${out.length} more balances`} you share.` });
      return out;
    });
    touched.forEach((g) => bus.group(g));
    return { connected: touched.length };
  });

  app.post('/v1/reminders', { config: { rateLimit: { max: 20 * config.rateLimitScale, timeWindow: '1 hour' } } }, async (req) => {
    const body = zReminder.parse(req.body);
    const { actor } = req;
    await groupAccess(db, body.groupId, actor.id, 'write');
    const group = await groupFor(db, actor.id, body.groupId);
    const to = group.members.find((m) => m.id === body.memberId);
    if (!to) throw notFound('That person');
    const owed = group.debts.filter((d) => d.from === to.id && d.to === group.myMemberId);
    if (!owed.length) throw new ApiError(409, 'nothing_owed', `${to.name} does not owe you anything here.`);
    let address = to.email;
    if (to.userId) address = (await db.select({ email: users.email }).from(users).where(eq(users.id, to.userId)))[0]?.email ?? null;
    let emailed = false;
    if (mailer.configured && address) {
      await mailer.send({ to: address, subject: `${actor.name} sent you a reminder`, text: `${body.message}\n\n${owed.map((d) => formatMoney(d.amountMinor, d.currency)).join(' and ')}${group.hidden ? '' : ` in ${group.name}`}\n\nSent with ${APP_NAME}` });
      emailed = true;
    }
    await db.transaction(async (tx) => {
      if (to.userId) await notify(tx, [to.userId], { kind: 'reminder', title: `Reminder from ${actor.name}`, body: body.message, groupId: group.id, entityType: 'group', entityId: group.id });
      await log(tx, { groupId: group.id, actor, action: 'reminded', entityType: 'member', entityId: to.id, after: { name: to.name } });
    });
    if (to.userId) bus.user(to.userId);
    bus.group(group.id);
    return { emailed, inApp: to.userId !== null, emailConfigured: mailer.configured, hasEmail: address !== null };
  });

  // ---- Notes board ----
  const noteView = ({ createdAt: _c, deletedAt: _d, ...n }: typeof groupNotes.$inferSelect) => n;
  app.get('/v1/groups/:id/notes', async (req) => {
    const { id } = params(req, 'id');
    await groupAccess(db, id, req.actor.id, 'read');
    return (await db.select().from(groupNotes).where(and(eq(groupNotes.groupId, id), isNull(groupNotes.deletedAt))).orderBy(desc(groupNotes.updatedAt))).map(noteView);
  });
  app.put('/v1/notes/:id', async (req) => {
    const { id } = params(req, 'id');
    const { baseVersion, ...body } = zSaveNote.parse(req.body);
    const { actor } = req;
    const note = await db.transaction(async (tx) => {
      await groupForWrite(tx, body.groupId, actor.id);
      const [row] = await tx.select().from(groupNotes).where(eq(groupNotes.id, id));
      if (row && row.groupId !== body.groupId) throw new ApiError(409, 'id_taken', 'That ID is already in use.');
      if (baseVersion === null) {
        if (row) return row;
        const [n] = await tx.insert(groupNotes).values({ id, ...body, updatedByName: actor.name }).returning();
        await log(tx, { groupId: body.groupId, actor, action: 'created', entityType: 'note', entityId: id, after: body });
        return n!;
      }
      if (!row || row.deletedAt) throw notFound('That note');
      if (row.version !== baseVersion) throw stale(noteView(row));
      const [n] = await tx.update(groupNotes).set({ title: body.title, body: body.body, updatedByName: actor.name, updatedAt: new Date(), version: row.version + 1 }).where(eq(groupNotes.id, id)).returning();
      await log(tx, { groupId: body.groupId, actor, action: 'updated', entityType: 'note', entityId: id, before: { title: row.title, body: row.body }, after: { title: body.title, body: body.body } });
      return n!;
    });
    bus.group(note.groupId);
    return noteView(note);
  });
  app.delete('/v1/notes/:id', async (req) => {
    const { id } = params(req, 'id');
    const { version } = zVersionQuery.parse(req.query);
    const [found] = await db.select().from(groupNotes).where(eq(groupNotes.id, id));
    if (!found) throw notFound('That note');
    await db.transaction(async (tx) => {
      await groupForWrite(tx, found.groupId, req.actor.id);
      const [row] = await tx.select().from(groupNotes).where(eq(groupNotes.id, id));
      if (row!.deletedAt) return;
      if (version !== null && row!.version !== version) throw stale(noteView(row!));
      await tx.update(groupNotes).set({ deletedAt: new Date(), version: row!.version + 1 }).where(eq(groupNotes.id, id));
      await log(tx, { groupId: found.groupId, actor: req.actor, action: 'deleted', entityType: 'note', entityId: id, before: { title: row!.title, body: row!.body } });
    });
    bus.group(found.groupId);
    return { ok: true };
  });
}
