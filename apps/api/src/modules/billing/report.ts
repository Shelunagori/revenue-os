import { sql } from 'kysely';
import type { IncrementalityReport } from '@revenue-os/shared';
import type { Tx } from '../../db/client.js';
import { convertMinor } from './fx.js';
import { ratesOn } from './fx-store.js';
import { ensureAccounts } from './ledger.js';
import { newcombeDiff, twoProportionPValue, wilson } from './stats.js';

export const METHOD =
  'Intent-to-treat on randomized holdout: every journey created in the range whose 72h window has closed; ' +
  'converted = an order completed the checkout inside the window (before or after contact). ' +
  'Lift = treated rate - holdout rate, 95% CI by Newcombe hybrid score (method 10), two-sided pooled z-test. See ADR-0028.';

/**
 * Treated vs holdout for journeys started in [from, to] (UTC days).
 * Journeys whose window is still open at `now` are excluded (right-censoring).
 */
export async function incrementality(
  tx: Tx,
  tenantId: string,
  from: string,
  to: string,
  now: Date,
): Promise<IncrementalityReport> {
  const { rows } = await sql<{
    is_holdout: boolean;
    converted: boolean;
    total_minor: string | null;
    currency: string | null;
    ordered_at: Date | null;
    open: boolean;
  }>`
    SELECT j.is_holdout,
           j.status IN ('recovered', 'cancelled') AS converted,
           o.total_minor, o.currency, COALESCE(o.source_created_at, o.created_at) AS ordered_at,
           j.expires_at > ${now} AS open
    FROM recovery_journeys j
    LEFT JOIN orders o ON o.id = j.recovered_order_id
    WHERE j.started_at >= ${from}::date AND j.started_at < (${to}::date + 1)`.execute(tx);

  const closed = rows.filter((r) => !r.open);
  const { currency: billing } = await ensureAccounts(tx, tenantId);
  let unconverted = 0;
  const revenue = { t: 0, h: 0 };
  for (const r of closed) {
    if (!r.converted || r.total_minor === null || !r.currency) continue;
    let amount = Number(r.total_minor);
    if (r.currency !== billing) {
      const rates = await ratesOn(tx, new Date(r.ordered_at ?? now));
      try {
        amount = convertMinor(amount, r.currency, billing, rates?.perEur ?? {}).amountMinor;
      } catch {
        unconverted++;
        continue;
      }
    }
    if (r.is_holdout) revenue.h += amount;
    else revenue.t += amount;
  }

  const t = closed.filter((r) => !r.is_holdout);
  const h = closed.filter((r) => r.is_holdout);
  const xt = t.filter((r) => r.converted).length;
  const xh = h.filter((r) => r.converted).length;
  const wt = wilson(xt, t.length);
  const wh = wilson(xh, h.length);
  const d = newcombeDiff(xt, t.length, xh, h.length);
  const insufficient = t.length < 30 || h.length < 30 || xt + xh < 10;
  const perT = t.length ? revenue.t / t.length : null;
  const perH = h.length ? revenue.h / h.length : null;

  const fees = await sql<{ s: string | null }>`
    SELECT COALESCE(SUM(c.fee_minor - c.reversed_fee_minor), 0) AS s FROM credits c
    JOIN recovery_journeys j ON j.id = c.journey_id
    WHERE c.status = 'credited' AND j.started_at >= ${from}::date AND j.started_at < (${to}::date + 1)`.execute(
    tx,
  );

  return {
    from,
    to,
    method: METHOD,
    treated: { journeys: t.length, converted: xt, rate: wt.p, ci95: [wt.low, wt.high] },
    holdout: { journeys: h.length, converted: xh, rate: wh.p, ci95: [wh.low, wh.high] },
    lift: {
      absolute: d.diff,
      ci95: d.low === null || d.high === null ? null : [d.low, d.high],
      relative: d.diff !== null && wh.p ? d.diff / wh.p : null,
      pValue: twoProportionPValue(xt, t.length, xh, h.length),
    },
    revenue: {
      currency: billing,
      treatedPerJourneyMinor: perT === null ? null : Math.round(perT),
      holdoutPerJourneyMinor: perH === null ? null : Math.round(perH),
      incrementalMinor:
        perT === null || perH === null ? null : Math.round((perT - perH) * t.length),
      feesBilledMinor: Number(fees.rows[0]?.s ?? 0),
      unconvertedOrders: unconverted,
    },
    significant: !insufficient && d.low !== null && d.high !== null && (d.low > 0 || d.high < 0),
    insufficientData: insufficient,
    excludedOpenWindows: rows.length - closed.length,
  };
}
