import { LIMITS, uuidv7, zId, zSaveLiveSplit } from '@app/contract';
import { expenses, liveSplitClaims, liveSplitGuests, liveSplitItems, liveSplits } from '../db/schema';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../context';
import type { Reader } from '../db';
import { ApiError, invalid, notFound } from '../errors';
import { groupAccess, groupForWrite } from '../permissions';
import { log } from '../services/activity';
import { hashToken, newToken } from '../services/tokens';
import { params } from './util';

type Bill = typeof liveSplits.$inferSelect;
/** Bills with their items and guests: three queries, however many bills there are. */
async function views(tx: Reader, rows: readonly Bill[]) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [items, guests, claims] = await Promise.all([
    tx.select().from(liveSplitItems).where(inArray(liveSplitItems.liveSplitId, ids)).orderBy(asc(liveSplitItems.position)),
    tx.select().from(liveSplitGuests).where(inArray(liveSplitGuests.liveSplitId, ids)).orderBy(asc(liveSplitGuests.createdAt)),
    tx.select({ itemId: liveSplitClaims.itemId, guestId: liveSplitClaims.guestId }).from(liveSplitClaims).innerJoin(liveSplitItems, eq(liveSplitItems.id, liveSplitClaims.itemId)).where(inArray(liveSplitItems.liveSplitId, ids)),
  ]);
  return rows.map(({ tokenHash: _t, createdBy: _c, createdAt: _a, ...rest }) => ({
    ...rest, guests: guests.filter((g) => g.liveSplitId === rest.id).map(({ id, name }) => ({ id, name })),
    items: items.filter((i) => i.liveSplitId === rest.id).map(({ id, name, kind, amountMinor }) => ({ id, name, kind, amountMinor, guestIds: claims.filter((c) => c.itemId === id).map((c) => c.guestId) })),
  }));
}
const view = async (tx: Reader, row: Bill) => (await views(tx, [row]))[0]!;
const isOver = (r: { status: string; expiresAt: Date }) => r.status !== 'open' || r.expiresAt <= new Date();

export async function liveSplitRoutes(app: FastifyInstance, { db, bus, config }: Services) {
  const link = (secret: string) => `${config.webUrl}/bill/${secret}`;
  const expiry = () => new Date(Date.now() + LIMITS.liveSplitHours * 3600_000);
  async function find(tx: Reader, id: string, userId: string) {
    const [r] = await tx.select().from(liveSplits).where(eq(liveSplits.id, id));
    if (!r || r.createdBy !== userId) throw notFound('That bill');
    await groupAccess(tx, r.groupId, userId, 'write');
    return r;
  }

  app.post('/v1/live-splits/:id', async (req) => {
    const { id } = params(req, 'id');
    const body = zSaveLiveSplit.parse(req.body);
    if (!body.items.some((i) => i.kind === 'item')) throw invalid('Add at least one item.');
    const secret = newToken();
    const made = await db.transaction(async (tx) => {
      await groupForWrite(tx, body.groupId, req.actor.id);
      const [taken] = await tx.select().from(liveSplits).where(eq(liveSplits.id, id));
      if (taken) throw new ApiError(409, 'id_taken', 'That bill was already shared.');
      const [row] = await tx.insert(liveSplits).values({ id, groupId: body.groupId, createdBy: req.actor.id, title: body.title, currency: body.currency, tokenHash: hashToken(secret), expiresAt: expiry() }).returning();
      await tx.insert(liveSplitItems).values(body.items.map((i, position) => ({ ...i, liveSplitId: id, position })));
      await log(tx, { groupId: body.groupId, actor: req.actor, action: 'created', entityType: 'live_split', entityId: id, after: { title: body.title } });
      return row!;
    });
    return { liveSplit: await view(db, made), url: link(secret) };
  });
  app.get('/v1/live-splits/:id', async (req) => view(db, await find(db, params(req, 'id').id, req.actor.id)));
  app.get('/v1/groups/:id/live-splits', async (req) => {
    const { id } = params(req, 'id');
    await groupAccess(db, id, req.actor.id, 'write');
    return views(db, await db.select().from(liveSplits).where(and(eq(liveSplits.groupId, id), eq(liveSplits.createdBy, req.actor.id), eq(liveSplits.status, 'open'))));
  });
  /** Makes a new link and stops the old one. */
  app.post('/v1/live-splits/:id/link', async (req) => {
    const r = await find(db, params(req, 'id').id, req.actor.id);
    if (r.status !== 'open') throw invalid('This bill is finished.');
    const secret = newToken();
    const [row] = await db.update(liveSplits).set({ tokenHash: hashToken(secret), expiresAt: expiry() }).where(eq(liveSplits.id, r.id)).returning();
    return { liveSplit: await view(db, row!), url: link(secret) };
  });
  app.post('/v1/live-splits/:id/finish', async (req) => {
    const { expenseId } = z.object({ expenseId: zId.nullable() }).parse(req.body);
    const r = await find(db, params(req, 'id').id, req.actor.id);
    if (expenseId) {
      const [e] = await db.select().from(expenses).where(and(eq(expenses.id, expenseId), eq(expenses.groupId, r.groupId)));
      if (!e) throw notFound('That expense');
    }
    const [row] = await db.update(liveSplits).set({ status: expenseId ? 'saved' : 'closed', expenseId }).where(eq(liveSplits.id, r.id)).returning();
    bus.user(r.createdBy);
    return view(db, row!);
  });
}

/** Routes for guests. The link's token is the only thing that lets them in, and it opens one bill only. */
export async function publicLiveSplitRoutes(app: FastifyInstance, { db, bus, config }: Services) {
  const limited = { config: { rateLimit: { max: 90 * config.rateLimitScale, timeWindow: '1 minute' } } };
  const strict = { config: { rateLimit: { max: 15 * config.rateLimitScale, timeWindow: '1 minute' } } };
  const secretOf = (req: FastifyRequest) => z.string().min(20).max(100).parse((req.params as { token?: string }).token);
  async function find(tx: Reader, req: FastifyRequest, lock = false) {
    const q = tx.select().from(liveSplits).where(eq(liveSplits.tokenHash, hashToken(secretOf(req))));
    const [r] = lock ? await q.for('update') : await q;
    if (!r) throw new ApiError(404, 'bill_gone', 'This link does not work any more. Ask for a new one.');
    if (isOver(r)) throw new ApiError(410, r.status === 'saved' ? 'bill_saved' : 'bill_expired', r.status === 'saved' ? 'This bill is finished and has been saved.' : 'This link has expired. Ask for a new one.');
    return r;
  }
  const publicView = async (r: typeof liveSplits.$inferSelect) => {
    const { groupId: _g, expenseId: _e, ...rest } = await view(db, r);
    return rest;
  };

  app.get('/v1/bills/:token', limited, async (req) => publicView(await find(db, req)));
  app.post('/v1/bills/:token/join', strict, async (req) => {
    const { name } = z.object({ name: z.string().trim().min(1, 'Enter your name.').max(40) }).parse(req.body);
    const guestToken = newToken();
    const { row, guestId } = await db.transaction(async (tx) => {
      const r = await find(tx, req, true);
      const [n] = await tx.select({ n: count() }).from(liveSplitGuests).where(eq(liveSplitGuests.liveSplitId, r.id));
      if (n!.n >= 50) throw invalid('This bill already has 50 people.');
      const id = uuidv7();
      await tx.insert(liveSplitGuests).values({ id, liveSplitId: r.id, name, tokenHash: hashToken(guestToken) });
      return { row: r, guestId: id };
    });
    bus.user(row.createdBy);
    return { guestId, guestToken, bill: await publicView(row) };
  });
  app.put('/v1/bills/:token/items/:itemId', limited, async (req) => {
    const itemId = zId.parse((req.params as { itemId?: string }).itemId);
    const { guestToken, mine } = z.object({ guestToken: z.string().max(100), mine: z.boolean() }).parse(req.body);
    const row = await db.transaction(async (tx) => {
      const r = await find(tx, req, true);
      const [guest] = await tx.select().from(liveSplitGuests).where(and(eq(liveSplitGuests.liveSplitId, r.id), eq(liveSplitGuests.tokenHash, hashToken(guestToken))));
      const [item] = await tx.select().from(liveSplitItems).where(and(eq(liveSplitItems.id, itemId), eq(liveSplitItems.liveSplitId, r.id), eq(liveSplitItems.kind, 'item')));
      if (!guest || !item) throw new ApiError(403, 'not_joined', 'Enter your name again to choose items.');
      if (mine) await tx.insert(liveSplitClaims).values({ itemId, guestId: guest.id }).onConflictDoNothing();
      else await tx.delete(liveSplitClaims).where(and(eq(liveSplitClaims.itemId, itemId), eq(liveSplitClaims.guestId, guest.id)));
      return r;
    });
    bus.user(row.createdBy);
    return publicView(row);
  });
}
