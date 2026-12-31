import { sql } from 'drizzle-orm';
import pg from 'pg';
import type { Db } from '../db';

type Send = (text: string) => void;
interface Message {
  /** Users to tell. */
  u: string[];
  /** The group that changed. */
  g?: string;
  /** Set when an account or its sessions changed, so every server forgets what it remembers about the user. */
  x?: true;
  /** Only their own khata changed. */
  k?: true;
  /** New notifications wait to go to phones. */
  p?: true;
}
const CHANNEL = 'app_live';

/**
 * Tells connected apps that something changed. It never carries the data itself: the app asks for it again and is
 * checked again. Messages go through PostgreSQL, so they reach people connected to any server process.
 */
export class LiveBus {
  private sockets = new Map<string, Set<Send>>();
  private client: pg.Client | null = null;
  private closed = false;
  private wait = 500;
  onAccountChange: (userId: string) => void = () => {};
  onNews: () => void = () => {};
  constructor(private db: Db, private url: string) {}

  async open(): Promise<void> {
    if (this.closed) return;
    const client = new pg.Client({ connectionString: this.url, keepAlive: true });
    client.on('error', () => {});
    client.on('end', () => {
      if (this.client !== client) return;
      this.client = null;
      if (!this.closed) setTimeout(() => void this.open(), (this.wait = Math.min(this.wait * 2, 30_000))).unref();
    });
    client.on('notification', (n) => {
      try { this.deliver(JSON.parse(n.payload ?? '') as Message); } catch { /* not ours */ }
    });
    try {
      await client.connect();
      await client.query(`listen ${CHANNEL}`);
      this.client = client;
      this.wait = 500;
    } catch (e) {
      await client.end().catch(() => {});
      if (this.closed) return;
      console.error('Live updates are waiting for the database:', (e as Error).message);
      setTimeout(() => void this.open(), (this.wait = Math.min(this.wait * 2, 30_000))).unref();
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    const c = this.client;
    this.client = null;
    await c?.end();
  }

  connect(userId: string, send: Send): () => void {
    const set = this.sockets.get(userId) ?? new Set();
    // One person's open tabs and phones. Past this, the oldest stops hearing changes and reconnects.
    if (set.size >= 20) set.delete(set.values().next().value!);
    this.sockets.set(userId, set.add(send));
    return () => {
      set.delete(send);
      if (set.size === 0) this.sockets.delete(userId);
    };
  }

  private deliver(m: Message): void {
    if (m.p) return this.onNews();
    const text = JSON.stringify(m.g ? { topic: 'group', groupId: m.g } : { topic: m.k ? 'khata' : 'you' });
    for (const id of m.u) {
      if (m.x) this.onAccountChange(id);
      else for (const send of this.sockets.get(id) ?? []) send(text);
    }
  }
  private publish(query: ReturnType<typeof sql>): void {
    this.db.execute(query).catch((e: Error) => { if (!this.closed) console.error('Live update failed:', e.message); });
  }
  user(userId: string): void {
    this.publish(sql`select pg_notify(${CHANNEL}, ${JSON.stringify({ u: [userId] } satisfies Message)})`);
  }
  khata(userId: string): void {
    this.publish(sql`select pg_notify(${CHANNEL}, ${JSON.stringify({ u: [userId], k: true } satisfies Message)})`);
  }
  account(userId: string): void {
    this.publish(sql`select pg_notify(${CHANNEL}, ${JSON.stringify({ u: [userId], x: true } satisfies Message)})`);
  }
  /** Looks up who is in the group now, so someone who has left hears nothing. */
  group(groupId: string): void {
    this.publish(sql`select pg_notify(${CHANNEL}, json_build_object('g', ${groupId}::text, 'u', json_agg(user_id))::text)
      from members where group_id = ${groupId} and active and user_id is not null having count(*) > 0`);
  }
}
