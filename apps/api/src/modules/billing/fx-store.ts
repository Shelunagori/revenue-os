import { sql } from 'kysely';
import type { Db, Tx } from '../../db/client.js';
import { fetchEcbDaily } from './fx.js';

/** Latest ECB rate set published on or before `onDate` (ECB skips weekends/holidays). */
export async function ratesOn(
  tx: Tx,
  onDate: Date,
): Promise<{ date: string; perEur: Record<string, number> } | null> {
  const day = onDate.toISOString().slice(0, 10);
  const { rows } = await sql<{ currency: string; per_eur: string; rate_date: string }>`
    SELECT currency, per_eur, to_char(rate_date, 'YYYY-MM-DD') AS rate_date FROM fx_rates
    WHERE rate_date = (SELECT max(rate_date) FROM fx_rates WHERE rate_date <= ${day}::date)`.execute(
    tx,
  );
  if (!rows.length) return null;
  return {
    date: rows[0]!.rate_date,
    perEur: Object.fromEntries(rows.map((r) => [r.currency, Number(r.per_eur)])),
  };
}

export async function refreshFx(db: Db, fetchFn: typeof fetch = fetch): Promise<number> {
  const { date, rates } = await fetchEcbDaily(fetchFn);
  await db.transaction().execute(async (tx) => {
    for (const [currency, rate] of Object.entries(rates)) {
      await tx
        .insertInto('fx_rates')
        .values({ currency, rate_date: date, per_eur: rate })
        .onConflict((oc) => oc.columns(['currency', 'rate_date']).doUpdateSet({ per_eur: rate }))
        .execute();
    }
  });
  return Object.keys(rates).length;
}
