import { LIMITS, uuidv7, zId, zJoinCode, type JoinPreview, type JoinRequest } from '@app/contract';
import { and, asc, count, eq, isNotNull, isNull } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import type { Reader, Tx } from '../db';
import { groups, joinRequests, members, users } from '../db/schema';
import { ApiError, invalid } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log, notify } from '../services/activity';
import { groupFor } from '../services/groups';
import { takePlace } from '../services/joining';
import { newJoinCode } from '../services/tokens';
import { params } from './util';

/**
 * Joining with a group's ID. The ID is short and easy to pass on, so it opens nothing by itself: whoever has it can
 * only ask, and an admin decides. An invite link needs no approval, because somebody in the group chose to send it.
 */
export async function joiningRoutes(app: FastifyInstance, { db, bus, config }: Services) {
  // Few enough that nobody finds groups by trying IDs.
  const limited = { config: { rateLimit: { max: 15 * config.rateLimitScale, timeWindow: '1 minute' } } };
  const code = (req: FastifyRequest) => zJoinCode.parse((req.params as { code?: string }).code);
  async function find(tx: Reader, joinCode: string) {
    const [group] = await tx.select().from(groups).where(and(eq(groups.joinCode, joinCode), isNull(groups.deletedAt)));
    if (!group || group.hidden) throw new ApiError(404, 'code_unknown', 'No group has this ID. Check it with the person who gave it to you.');
    return group;
  }
  const admins = (tx: Reader, groupId: string) => tx.select({ userId: members.userId }).from(members)
    .where(and(eq(members.groupId, groupId), eq(members.active, true), eq(members.role, 'owner'), isNotNull(members.userId))).then((l) => l.map((m) => m.userId!));
  async function preview(tx: Reader, joinCode: string, userId: string): Promise<JoinPreview> {
    const g = await find(tx, joinCode);
    const [mine] = await tx.select({ id: members.id }).from(members).where(and(eq(members.groupId, g.id), eq(members.userId, userId), eq(members.active, true)));
    const [asked] = await tx.select().from(joinRequests).where(and(eq(joinRequests.groupId, g.id), eq(joinRequests.userId, userId)));
    const [n] = await tx.select({ n: count() }).from(members).where(and(eq(members.groupId, g.id), eq(members.active, true)));
    return { groupId: mine ? g.id : null, groupName: g.name, groupType: g.type, people: n!.n, state: mine ? 'member' : asked ? (asked.declinedAt ? 'declined' : 'waiting') : 'none' };
  }

  app.get('/v1/join-codes/:code', limited, (req) => preview(db, code(req), req.actor.id));

  app.post('/v1/join-codes/:code/request', limited, async (req) => {
    const joinCode = code(req);
    const { actor } = req;
    const told = await db.transaction(async (tx) => {
      const first = await find(tx, joinCode);
      await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, first.id)).for('update');
      const g = await find(tx, joinCode);
      const { state } = await preview(tx, joinCode, actor.id);
      if (state === 'member' || state === 'waiting') return null;
      const [old] = await tx.select().from(joinRequests).where(and(eq(joinRequests.groupId, g.id), eq(joinRequests.userId, actor.id)));
      if (old?.declinedAt && old.declinedAt.getTime() > Date.now() - LIMITS.askAgainHours * 3600_000) throw new ApiError(429, 'declined', 'An admin said no to your request. You can ask again tomorrow.');
      if (old) await tx.update(joinRequests).set({ declinedAt: null, createdAt: new Date() }).where(eq(joinRequests.id, old.id));
      else await tx.insert(joinRequests).values({ id: uuidv7(), groupId: g.id, userId: actor.id });
      const people = await admins(tx, g.id);
      await notify(tx, people, { kind: 'join_request', title: `${actor.name} wants to join`, body: `Let them into ${g.name}, or say no.`, groupId: g.id, entityType: 'join_request', entityId: g.id });
      return g.id;
    });
    if (told) bus.group(told);
    return preview(db, joinCode, actor.id);
  });
  app.delete('/v1/join-codes/:code/request', async (req) => {
    const joinCode = code(req);
    const g = await find(db, joinCode);
    // One that was turned down stays, so taking it back is no way around the wait.
    await db.delete(joinRequests).where(and(eq(joinRequests.groupId, g.id), eq(joinRequests.userId, req.actor.id), isNull(joinRequests.declinedAt)));
    bus.group(g.id);
    return preview(db, joinCode, req.actor.id);
  });
  /** Groups the person asked to join and has not heard back from. */
  app.get('/v1/me/join-requests', (req) => db.select({ code: groups.joinCode, groupName: groups.name, groupType: groups.type }).from(joinRequests)
    .innerJoin(groups, and(eq(groups.id, joinRequests.groupId), isNull(groups.deletedAt), isNotNull(groups.joinCode)))
    .where(and(eq(joinRequests.userId, req.actor.id), isNull(joinRequests.declinedAt))).orderBy(asc(joinRequests.createdAt)));

  // ---- For admins ----
  app.get('/v1/groups/:id/join-requests', async (req): Promise<JoinRequest[]> => {
    const { id } = params(req, 'id');
    await groupAccess(db, id, req.actor.id, 'owner');
    const rows = await db.select({ id: joinRequests.id, userId: users.id, name: users.name, createdAt: joinRequests.createdAt }).from(joinRequests).innerJoin(users, eq(users.id, joinRequests.userId))
      .where(and(eq(joinRequests.groupId, id), isNull(joinRequests.declinedAt))).orderBy(asc(joinRequests.createdAt));
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  });
  async function waiting(tx: Tx, groupId: string, id: string) {
    const [row] = await tx.select({ request: joinRequests, name: users.name }).from(joinRequests).innerJoin(users, eq(users.id, joinRequests.userId)).where(and(eq(joinRequests.id, id), eq(joinRequests.groupId, groupId), isNull(joinRequests.declinedAt)));
    if (!row) throw new ApiError(404, 'request_gone', 'This request was already answered or taken back.');
    return { person: { id: row.request.userId, name: row.name } };
  }
  /** `memberId`: the name already on the list that this person takes over, with everything saved under it. */
  app.post('/v1/groups/:id/join-requests/:requestId/approve', async (req) => {
    const { id, requestId } = params(req, 'id', 'requestId');
    const { memberId } = z.object({ memberId: zId.nullable().default(null) }).parse(req.body ?? {});
    const { actor } = req;
    const personId = await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, actor.id, 'owner');
      const { person } = await waiting(tx, id, requestId);
      const people = await tx.select().from(members).where(eq(members.groupId, id));
      const active = people.filter((m) => m.active);
      if (!active.some((m) => m.userId === person.id)) {
        const former = people.some((m) => m.userId === person.id);
        if (!memberId && !former && people.length >= LIMITS.groupMembers) throw invalid(`A group can have up to ${LIMITS.groupMembers} people.`);
        const joined = await takePlace(tx, { groupId: id, person, memberId: former ? null : memberId, free: active.filter((m) => !m.userId), role: 'write' });
        await log(tx, { groupId: id, actor, action: 'admitted', entityType: 'member', entityId: joined.memberId, after: { name: joined.name } });
        await notify(tx, active.flatMap((m) => (m.userId && m.userId !== actor.id ? [m.userId] : [])), { kind: 'joined', title: `${person.name} joined`, body: `They are now in ${group.name}.`, groupId: id, entityType: 'group', entityId: id });
        await notify(tx, [person.id], { kind: 'joined', title: `You’re in ${group.name}`, body: `${actor.name} let you in.`, groupId: id, entityType: 'group', entityId: id });
      }
      await tx.delete(joinRequests).where(eq(joinRequests.id, requestId));
      return person.id;
    });
    bus.group(id);
    bus.user(personId);
    return groupFor(db, actor.id, id);
  });
  app.post('/v1/groups/:id/join-requests/:requestId/decline', async (req) => {
    const { id, requestId } = params(req, 'id', 'requestId');
    const personId = await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, req.actor.id, 'owner');
      const { person } = await waiting(tx, id, requestId);
      await tx.update(joinRequests).set({ declinedAt: new Date() }).where(eq(joinRequests.id, requestId));
      // Without the group, because this person cannot open it.
      await notify(tx, [person.id], { kind: 'declined', title: `Not let into ${group.name}`, body: 'An admin said no to your request to join.' });
      return person.id;
    });
    bus.group(id);
    bus.user(personId);
    return { ok: true };
  });
  /** A new ID stops the old one. Without an ID nobody can ask to join. */
  const change = (made: () => string | null) => async (req: FastifyRequest) => {
    const { id } = params(req, 'id');
    await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, req.actor.id, 'owner');
      if (group.hidden) throw invalid('This balance is between two people, so nobody else can join.');
      const joinCode = made();
      if (!joinCode && !group.joinCode) return;
      await tx.update(groups).set({ joinCode, version: group.version + 1 }).where(eq(groups.id, id));
      await log(tx, { groupId: id, actor: req.actor, action: joinCode ? 'code_changed' : 'code_removed', entityType: 'group', entityId: id });
    });
    bus.group(id);
    return groupFor(db, req.actor.id, id);
  };
  app.post('/v1/groups/:id/join-code', change(newJoinCode));
  app.delete('/v1/groups/:id/join-code', change(() => null));
}
