import { CATEGORIES } from '@app/contract';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import pg from 'pg';
import { root } from '../config';
import * as schema from './schema';

pg.types.setTypeParser(1082, (v) => v); // keep dates as YYYY-MM-DD text

export { schema };
export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Reader = Db | Tx;

export function openDb(url: string, max = 10) {
  const pool = new pg.Pool({
    connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, keepAlive: true,
    // A stuck query gives its connection back instead of holding up everyone else.
    statement_timeout: 20_000, idle_in_transaction_session_timeout: 30_000,
  });
  pool.on('error', (e) => console.error('Database connection lost:', e.message));
  return { db: drizzle(pool, { schema }) as Db, pool, close: () => pool.end() };
}

/** Creates the database when it is missing. Only used in development and tests. */
export async function ensureDatabase(url: string): Promise<void> {
  const target = new URL(url);
  const name = target.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unexpected database name: ${name}`);
  target.pathname = '/postgres';
  const client = new pg.Client({ connectionString: target.href });
  await client.connect();
  const found = await client.query('select 1 from pg_database where datname = $1', [name]);
  if (!found.rowCount) await client.query(`create database "${name}"`);
  await client.end();
}

export async function migrateDb(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder: path.join(root, 'drizzle') });
  await db.insert(schema.categories)
    .values(CATEGORIES.map(({ id, key, name, icon, color }) => ({ id, key, name, icon, color })))
    .onConflictDoUpdate({
      target: schema.categories.id,
      set: { key: sql`excluded.key`, name: sql`excluded.name`, icon: sql`excluded.icon`, color: sql`excluded.color` },
    });
}

/** A list of objects as one JSON column, so a record and everything attached to it come back in one round trip. */
export const jsonList = <T>(fields: string, from: string, order: string): SQL<T[]> =>
  sql<T[]>`(select coalesce(json_agg(json_build_object(${sql.raw(fields)}) order by ${sql.raw(order)}), '[]'::json) from ${sql.raw(from)})`;

/** True for "that ID, link or name is already taken", which two requests at the same moment can cause. */
export function isTaken(e: unknown, constraint?: string): boolean {
  const cause = (e as { cause?: unknown }).cause ?? e;
  const { code, constraint: found } = cause as { code?: string; constraint?: string };
  return code === '23505' && (!constraint || found === constraint);
}
