import { eq, lt, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { attempts } from '../db/schema';
import { tooMany } from '../errors';

/** Counts tries in the database, so the limit holds however many server processes there are. */
export async function limitTries(db: Db, key: string, max: number, seconds: number, message?: string): Promise<void> {
  const until = sql`now() + make_interval(secs => ${seconds})`;
  const [row] = await db.insert(attempts).values({ key, count: 1, resetsAt: until as unknown as Date }).onConflictDoUpdate({
    target: attempts.key,
    set: { count: sql`case when ${attempts.resetsAt} < now() then 1 else ${attempts.count} + 1 end`, resetsAt: sql`case when ${attempts.resetsAt} < now() then ${until} else ${attempts.resetsAt} end` },
  }).returning();
  if (row!.count > max) throw tooMany(Math.max(1, Math.ceil((row!.resetsAt.getTime() - Date.now()) / 1000)), message);
}
export const clearTries = (db: Db, key: string) => db.delete(attempts).where(eq(attempts.key, key));
export const pruneTries = (db: Db) => db.delete(attempts).where(lt(attempts.resetsAt, new Date()));
