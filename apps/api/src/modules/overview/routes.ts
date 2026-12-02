import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { withContext, type Db } from '../../db/client.js';
import { walletState } from '../billing/ledger.js';
import { incrementality } from '../billing/report.js';

const DAY = 86_400_000;

/**
 * Merchant overview: one headline number ("Recovered this week"), a 30-day
 * daily series, the funnel and the holdout lift. All money in the billing currency.
 */
export async function overviewRoutes(
  app: FastifyInstance,
  { db, clock }: { db: Db; clock: () => Date },
) {
  const read = { preHandler: app.requireRole('owner', 'admin', 'agent') };
  const ctx = (req: FastifyRequest) => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });

  app.get('/overview', read, async (req) => {
    const now = clock();
    const weekAgo = new Date(now.getTime() - 7 * DAY);
    const twoWeeksAgo = new Date(now.getTime() - 14 * DAY);
    const monthAgo = new Date(now.getTime() - 30 * DAY);
    return withContext(db, ctx(req), async (tx) => {
      const wallet = await walletState(tx, req.auth!.tenantId!);
      const week = await sql<{ cur: string; prev: string; orders: string; fees: string }>`
        SELECT
          COALESCE(sum(order_amount_billing_minor) FILTER (WHERE evaluated_at >= ${weekAgo}), 0) AS cur,
          COALESCE(sum(order_amount_billing_minor) FILTER (WHERE evaluated_at >= ${twoWeeksAgo} AND evaluated_at < ${weekAgo}), 0) AS prev,
          count(*) FILTER (WHERE evaluated_at >= ${weekAgo}) AS orders,
          COALESCE(sum(fee_minor - reversed_fee_minor) FILTER (WHERE evaluated_at >= ${weekAgo}), 0) AS fees
        FROM credits WHERE status = 'credited' AND evaluated_at <= ${now}`.execute(tx);
      const daily = await sql<{ day: string; recovered: string; fees: string; orders: string }>`
        SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
               COALESCE(sum(c.order_amount_billing_minor), 0) AS recovered,
               COALESCE(sum(c.fee_minor - c.reversed_fee_minor), 0) AS fees,
               count(c.id) AS orders
        FROM generate_series(date_trunc('day', ${monthAgo}::timestamptz), date_trunc('day', ${now}::timestamptz), interval '1 day') d
        LEFT JOIN credits c ON c.status = 'credited' AND date_trunc('day', c.evaluated_at) = d AND c.evaluated_at <= ${now}
        GROUP BY d ORDER BY d`.execute(tx);
      const funnel = await sql<{
        journeys: string;
        contacted: string;
        clicked: string;
        recovered: string;
        via_link: string;
        via_code: string;
        via_call: string;
      }>`
        SELECT
          (SELECT count(*) FROM recovery_journeys WHERE started_at >= ${monthAgo} AND NOT is_holdout) AS journeys,
          (SELECT count(DISTINCT m.journey_id) FROM outbound_messages m JOIN recovery_journeys j ON j.id = m.journey_id
             WHERE j.started_at >= ${monthAgo} AND m.status IN ('sent', 'delivered')) AS contacted,
          (SELECT count(DISTINCT l.journey_id) FROM link_clicks l JOIN recovery_journeys j ON j.id = l.journey_id
             WHERE j.started_at >= ${monthAgo} AND NOT l.is_bot) AS clicked,
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${monthAgo} AND c.status = 'credited') AS recovered,
          -- Each credited order counted once, by its strongest evidence: link, else code, else call.
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${monthAgo} AND c.status = 'credited'
               AND 'link_click' = ANY (c.reasons)) AS via_link,
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${monthAgo} AND c.status = 'credited'
               AND NOT 'link_click' = ANY (c.reasons) AND 'discount_code' = ANY (c.reasons)) AS via_code,
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${monthAgo} AND c.status = 'credited'
               AND NOT 'link_click' = ANY (c.reasons) AND NOT 'discount_code' = ANY (c.reasons)) AS via_call`.execute(
        tx,
      );
      const lift = await incrementality(
        tx,
        req.auth!.tenantId!,
        monthAgo.toISOString().slice(0, 10),
        now.toISOString().slice(0, 10),
        now,
      );
      const w = week.rows[0]!;
      const f = funnel.rows[0]!;
      return {
        currency: wallet.currency,
        recoveredThisWeekMinor: Number(w.cur),
        recoveredPrevWeekMinor: Number(w.prev),
        recoveredOrdersThisWeek: Number(w.orders),
        feesThisWeekMinor: Number(w.fees),
        wallet,
        daily: daily.rows.map((d) => ({
          date: d.day,
          recoveredMinor: Number(d.recovered),
          feesMinor: Number(d.fees),
          orders: Number(d.orders),
        })),
        funnel: {
          journeys: Number(f.journeys),
          contacted: Number(f.contacted),
          clicked: Number(f.clicked),
          recovered: Number(f.recovered),
          viaLink: Number(f.via_link),
          viaCode: Number(f.via_code),
          viaCall: Number(f.via_call),
        },
        lift: {
          absolute: lift.lift.absolute,
          ci95: lift.lift.ci95,
          significant: lift.significant,
          insufficientData: lift.insufficientData,
          treatedRate: lift.treated.rate,
          holdoutRate: lift.holdout.rate,
        },
      };
    });
  });
}
