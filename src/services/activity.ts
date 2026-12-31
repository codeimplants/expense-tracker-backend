import { uuidv7 } from '@app/contract';
import { sql } from 'drizzle-orm';
import type { Actor } from '../context';
import type { Tx } from '../db';
import { activityLog, notifications } from '../db/schema';

export interface Entry {
  groupId: string;
  actor: Pick<Actor, 'name'> & { id: string | null };
  action: string;
  entityType: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
}
/** Money inside a snapshot is stored as text, the same as in JSON sent to the app. */
export const plain = (v: unknown): unknown => (v ? JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x))) : null);

export async function log(tx: Tx, ...entries: Entry[]): Promise<void> {
  if (!entries.length) return;
  await tx.insert(activityLog).values(entries.map((e) => ({
    id: uuidv7(), groupId: e.groupId, actorUserId: e.actor.id, actorName: e.actor.name, action: e.action,
    entityType: e.entityType, entityId: e.entityId, before: plain(e.before), after: plain(e.after), createdAt: new Date(),
  })));
}

export async function notify(tx: Tx, userIds: Iterable<string>, n: {
  kind: string; title: string; body: string; groupId?: string; entityType?: string; entityId?: string;
}): Promise<void> {
  const rows = [...new Set(userIds)].map((userId) => ({ id: uuidv7(), userId, ...n, createdAt: new Date() }));
  if (!rows.length) return;
  await tx.insert(notifications).values(rows);
  // PostgreSQL passes this on only once the change is saved. See LiveBus.
  await tx.execute(sql`select pg_notify('app_live', '{"u":[],"p":true}')`);
}
