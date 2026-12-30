import { exchangeRates } from '../db/schema';
import { divideRates, isCurrency, isRate } from '@app/money';
import { desc } from 'drizzle-orm';
import type { Db } from '../db';

export interface Rate {
  rate: string;
  date: string;
  source: string;
}
export interface RateService {
  enabled: boolean;
  /** Units of `to` for one `from`, or null when it is not known. Callers must then ask the user. */
  get(from: string, to: string): Promise<Rate | null>;
}

const SOURCE = 'open.er-api.com';

export function createRates(db: Db, url: string | null, load: typeof fetch = fetch): RateService {
  let table: { date: string; perUsd: Map<string, string>; loadedAt: number } | null = null;

  async function refresh(): Promise<void> {
    if (table && Date.now() - table.loadedAt < 6 * 3600_000) return;
    if (url) {
      try {
        const res = await load(url, { signal: AbortSignal.timeout(8000) });
        // Read the digits as text. JSON.parse would turn them into floating point.
        const text = await res.text();
        const perUsd = new Map<string, string>();
        for (const m of text.matchAll(/"([A-Z]{3})"\s*:\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g)) {
          if (isCurrency(m[1]!) && isRate(m[2]!)) perUsd.set(m[1]!, m[2]!);
        }
        const unix = /"time_last_update_unix"\s*:\s*(\d+)/.exec(text)?.[1];
        if (res.ok && perUsd.size > 0) {
          const date = new Date(unix ? Number(unix) * 1000 : Date.now()).toISOString().slice(0, 10);
          perUsd.set('USD', '1');
          table = { date, perUsd, loadedAt: Date.now() };
          await db.insert(exchangeRates)
            .values([...perUsd].map(([currency, v]) => ({ currency, rateDate: date, perUsd: v, source: SOURCE })))
            .onConflictDoNothing();
          return;
        }
      } catch {
        // Fall through to the last rates we saved.
      }
    }
    if (table) return;
    const [latest] = await db.select().from(exchangeRates).orderBy(desc(exchangeRates.rateDate)).limit(1);
    if (!latest) return;
    const rows = await db.query.exchangeRates.findMany({ where: (t, { eq }) => eq(t.rateDate, latest.rateDate) });
    table = { date: latest.rateDate, perUsd: new Map(rows.map((r) => [r.currency, r.perUsd])), loadedAt: Date.now() - 5 * 3600_000 };
  }

  return {
    enabled: url !== null,
    async get(from, to) {
      await refresh();
      const a = table?.perUsd.get(from);
      const b = table?.perUsd.get(to);
      if (!table || !a || !b) return null;
      return { rate: divideRates(b, a), date: table.date, source: SOURCE };
    },
  };
}
