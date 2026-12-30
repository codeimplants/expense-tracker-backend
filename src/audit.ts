// Compares every group's running totals with its expenses. `--fix` works the wrong ones out again.
import { eq } from 'drizzle-orm';
import { loadConfig } from './config';
import { openDb } from './db';
import { groups } from './db/schema';
import { recount } from './services/expenses';
import { findWrongTotals } from './services/totals';

const { db, close } = openDb(loadConfig().databaseUrl, 2);
const wrong = await findWrongTotals(db, null);
console.log(wrong.length ? `${wrong.length} groups have wrong totals:\n${wrong.join('\n')}` : 'Every total matches.');
if (process.argv.includes('--fix')) {
  for (const id of wrong) {
    await db.transaction(async (tx) => {
      const [g] = await tx.select().from(groups).where(eq(groups.id, id)).for('update');
      await recount(tx, { id: '00000000-0000-0000-0000-000000000000', name: 'Audit', sessionId: '' }, id, g!.currency, () => undefined);
    });
    console.log(`Fixed ${id}`);
  }
}
await close();
