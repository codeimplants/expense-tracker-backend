import { LIMITS, uuidv7, zId } from '@app/contract';
import { groups, invites, joinRequests, members } from '../db/schema';
import { and, asc, desc, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import type { Reader } from '../db';
import { ApiError, invalid, notFound } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log, notify } from '../services/activity';
import { groupFor } from '../services/groups';
import { takePlace } from '../services/joining';
import { hashToken, newToken } from '../services/tokens';
import { params } from './util';

const token = (req: FastifyRequest) => z.string().min(20).max(100).parse((req.params as { token?: string }).token);

export async function inviteRoutes(app: FastifyInstance, { db, bus, config }: Services) {
  const limited = { config: { rateLimit: { max: 30 * config.rateLimitScale, timeWindow: '1 minute' } } };
  const view = ({ tokenHash: _t, createdBy: _c, ...i }: typeof invites.$inferSelect) => i;

  app.get('/v1/groups/:id/invites', async (req) => {
    const { id } = params(req, 'id');
    await groupAccess(db, id, req.actor.id, 'write');
    return (await db.select().from(invites).where(and(eq(invites.groupId, id), isNull(invites.revokedAt), gt(invites.expiresAt, new Date()))).orderBy(desc(invites.createdAt))).map(view);
  });

  /** The token is returned once and never stored, so the link cannot be looked up later. */
  app.post('/v1/groups/:id/invites', async (req) => {
    const { id } = params(req, 'id');
    const { memberId } = z.object({ memberId: zId.nullable().default(null) }).parse(req.body ?? {});
    const secret = newToken();
    const invite = await db.transaction(async (tx) => {
      const { group } = await groupForWrite(tx, id, req.actor.id);
      let target = memberId;
      if (group.hidden) {
        const [other] = await tx.select().from(members).where(and(eq(members.groupId, id), isNull(members.userId), eq(members.active, true)));
        if (!other) throw invalid('This person already has an account.');
        target = other.id;
      } else if (target) {
        const [m] = await tx.select().from(members).where(and(eq(members.id, target), eq(members.groupId, id), isNull(members.userId)));
        if (!m) throw notFound('That person');
      }
      const [made] = await tx.insert(invites).values({
        id: uuidv7(), groupId: id, tokenHash: hashToken(secret), role: 'write', memberId: target, createdBy: req.actor.id,
        expiresAt: new Date(Date.now() + LIMITS.inviteDays * 86400_000),
      }).returning();
      await log(tx, { groupId: id, actor: req.actor, action: 'created', entityType: 'invite', entityId: made!.id });
      return made!;
    });
    return { invite: view(invite), token: secret, url: `${config.webUrl}/join/${secret}` };
  });

  app.delete('/v1/invites/:id', async (req) => {
    const { id } = params(req, 'id');
    const [i] = await db.select().from(invites).where(eq(invites.id, id));
    if (!i) throw notFound('That invite');
    await db.transaction(async (tx) => {
      await groupForWrite(tx, i.groupId, req.actor.id);
      if (i.revokedAt) return;
      await tx.update(invites).set({ revokedAt: new Date() }).where(eq(invites.id, id));
      await log(tx, { groupId: i.groupId, actor: req.actor, action: 'deleted', entityType: 'invite', entityId: id });
    });
    return { ok: true };
  });

  async function open(tx: Reader, secret: string) {
    const [row] = await tx.select({ invite: invites, group: groups }).from(invites)
      .innerJoin(groups, and(eq(groups.id, invites.groupId), isNull(groups.deletedAt)))
      .where(and(eq(invites.tokenHash, hashToken(secret)), isNull(invites.revokedAt), gt(invites.expiresAt, new Date())));
    if (!row) throw new ApiError(404, 'invite_gone', 'This invite has expired or was cancelled. Ask for a new link.');
    const people = await tx.select().from(members).where(and(eq(members.groupId, row.group.id), eq(members.active, true))).orderBy(asc(members.name));
    const free = people.filter((m) => m.userId === null && (!row.invite.memberId || m.id === row.invite.memberId));
    return { ...row, people, free };
  }

  app.get('/v1/invites/token/:token', limited, async (req) => {
    const { invite, group, people, free } = await open(db, token(req));
    const alreadyMember = people.some((m) => m.userId === req.actor.id);
    return {
      groupId: group.id, groupName: group.name, groupType: group.type, hidden: group.hidden, alreadyMember,
      invitedBy: people.find((m) => m.userId === invite.createdBy)?.name ?? 'Someone',
      mustClaim: group.hidden, claimable: free.map((m) => ({ id: m.id, name: m.name })),
    };
  });

  app.post('/v1/invites/token/:token/accept', limited, async (req) => {
    const secret = token(req);
    const { memberId } = z.object({ memberId: zId.nullable() }).parse(req.body);
    const { actor } = req;
    const groupId = await db.transaction(async (tx) => {
      const first = await open(tx, secret);
      await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, first.group.id)).for('update');
      const { invite, group, people, free } = await open(tx, secret);
      if (people.some((m) => m.userId === actor.id)) return group.id;
      if (group.hidden && !memberId) throw invalid('Confirm that this is you to continue.');
      const joined = await takePlace(tx, { groupId: group.id, person: actor, memberId, free, role: invite.role });
      await log(tx, { groupId: group.id, actor, action: joined.how, entityType: 'member', entityId: joined.memberId, after: { name: joined.name } });
      await tx.delete(joinRequests).where(and(eq(joinRequests.groupId, group.id), eq(joinRequests.userId, actor.id)));
      await notify(tx, people.flatMap((m) => (m.userId ? [m.userId] : [])), {
        kind: 'joined', title: `${actor.name} joined`, body: group.hidden ? 'You now share one balance, and both of you can add expenses.' : `They are now in ${group.name}.`,
        groupId: group.id, entityType: 'group', entityId: group.id,
      });
      return group.id;
    });
    bus.group(groupId);
    return groupFor(db, actor.id, groupId);
  });
}
