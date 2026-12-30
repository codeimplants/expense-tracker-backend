import { sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, root } from './config';
import { migrateDb, openDb } from './db';

// `--check` lists what is waiting and changes nothing. Exit code 10 means something is.
const { db, close } = openDb(loadConfig().databaseUrl, 1);
const { entries } = JSON.parse(readFileSync(path.join(root, 'drizzle', 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
const { rows: [has] } = await db.execute<{ t: string | null }>(sql`select to_regclass('drizzle.__drizzle_migrations')::text as t`);
const { rows: [last] } = has?.t ? await db.execute<{ at: string | null }>(sql`select max(created_at)::text as at from drizzle.__drizzle_migrations`) : { rows: [] };
const waiting = entries.filter((e) => e.when > Number(last?.at ?? 0)).map((e) => e.tag);
if (process.argv.includes('--check')) {
  console.log(waiting.length ? `Waiting: ${waiting.join(', ')}` : 'The database is up to date.');
  if (waiting.length) process.exitCode = 10;
} else {
  await migrateDb(db);
  console.log(waiting.length ? `Applied: ${waiting.join(', ')}` : 'The database was already up to date.');
}
await close();
