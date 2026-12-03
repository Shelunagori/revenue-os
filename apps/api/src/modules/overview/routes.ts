import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import {
  OverviewQuery,
  rangeBounds,
  type ActivityItem,
  type AttentionItem,
  type OverviewResponse,
} from '@revenue-os/shared';
import { parse } from '../../lib/errors.js';
import { shoppersByJourney } from '../journeys/shopper.js';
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

  app.get('/overview', read, async (req): Promise<OverviewResponse> => {
    const { range } = parse(OverviewQuery, req.query);
    const now = clock();
    const { from, prevFrom } = rangeBounds(range, now);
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
        reached: string;
        engaged: string;
        clicked: string;
        recovered: string;
        via_link: string;
        via_code: string;
        via_call: string;
      }>`
        SELECT
          (SELECT count(*) FROM recovery_journeys WHERE started_at >= ${from} AND NOT is_holdout) AS journeys,
          (SELECT count(*) FROM recovery_journeys j WHERE j.started_at >= ${from} AND (
             EXISTS (SELECT 1 FROM outbound_messages m WHERE m.journey_id = j.id AND m.status IN ('sent', 'delivered'))
             OR EXISTS (SELECT 1 FROM calls k WHERE k.journey_id = j.id))) AS reached,
          (SELECT count(*) FROM recovery_journeys j WHERE j.started_at >= ${from} AND (
             EXISTS (SELECT 1 FROM link_clicks l WHERE l.journey_id = j.id AND NOT l.is_bot)
             OR EXISTS (SELECT 1 FROM inbound_messages i WHERE i.journey_id = j.id)
             OR EXISTS (SELECT 1 FROM calls k WHERE k.journey_id = j.id AND k.turns > 0))) AS engaged,
          (SELECT count(DISTINCT m.journey_id) FROM outbound_messages m JOIN recovery_journeys j ON j.id = m.journey_id
             WHERE j.started_at >= ${from} AND m.status IN ('sent', 'delivered')) AS contacted,
          (SELECT count(DISTINCT l.journey_id) FROM link_clicks l JOIN recovery_journeys j ON j.id = l.journey_id
             WHERE j.started_at >= ${from} AND NOT l.is_bot) AS clicked,
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${from} AND c.status = 'credited') AS recovered,
          -- Each credited order counted once, by its strongest evidence: link, else code, else call.
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${from} AND c.status = 'credited'
               AND 'link_click' = ANY (c.reasons)) AS via_link,
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${from} AND c.status = 'credited'
               AND NOT 'link_click' = ANY (c.reasons) AND 'discount_code' = ANY (c.reasons)) AS via_code,
          (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id
             WHERE j.started_at >= ${from} AND c.status = 'credited'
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

      /* ---- KPIs for the chosen range vs the previous period of equal length ---- */
      const k = (
        await sql<{ cur: string; prev: string; orders: string; prev_orders: string }>`
        SELECT
          COALESCE(sum(order_amount_billing_minor) FILTER (WHERE evaluated_at >= ${from}), 0) AS cur,
          COALESCE(sum(order_amount_billing_minor) FILTER (WHERE evaluated_at < ${from}), 0) AS prev,
          count(*) FILTER (WHERE evaluated_at >= ${from}) AS orders,
          count(*) FILTER (WHERE evaluated_at < ${from}) AS prev_orders
        FROM credits WHERE status = 'credited' AND evaluated_at >= ${prevFrom} AND evaluated_at <= ${now}`.execute(
          tx,
        )
      ).rows[0]!;
      const sparkDays = Math.max(7, Math.round((now.getTime() - from.getTime()) / DAY));
      const sparkRows = (
        await sql<{ rev: string; orders: string }>`
        SELECT COALESCE(sum(c.order_amount_billing_minor), 0) AS rev, count(c.id) AS orders
        FROM generate_series(date_trunc('day', ${new Date(now.getTime() - (sparkDays - 1) * DAY)}::timestamptz),
                             date_trunc('day', ${now}::timestamptz), interval '1 day') d
        LEFT JOIN credits c ON c.status = 'credited' AND date_trunc('day', c.evaluated_at) = d AND c.evaluated_at <= ${now}
        GROUP BY d ORDER BY d`.execute(tx)
      ).rows;
      // long ranges become weekly points so a sparkline stays readable
      const bucket = (xs: number[]) => {
        if (xs.length <= 31) return xs;
        const out: number[] = [];
        for (let i = xs.length % 7; i < xs.length; i += 7)
          out.push(xs.slice(i, i + 7).reduce((a, b) => a + b, 0));
        return out;
      };
      const fees14 = (
        await sql<{
          fees: string;
        }>`SELECT COALESCE(sum(fee_minor - reversed_fee_minor), 0) AS fees FROM credits
          WHERE status = 'credited' AND evaluated_at >= ${new Date(now.getTime() - 14 * DAY)} AND evaluated_at <= ${now}`.execute(
          tx,
        )
      ).rows[0]!;
      const perDay = Number(fees14.fees) / 14;
      const runwayDays = perDay > 0 ? Math.max(0, Math.floor(wallet.balanceMinor / perDay)) : null;

      /* ---- revenue by channel: each credited order once, by its strongest evidence ---- */
      const ch = (
        await sql<{ channel: 'link' | 'ai_call' | 'human' | 'code'; orders: string; rev: string }>`
        SELECT CASE
            WHEN 'link_click' = ANY (c.reasons) THEN 'link'
            WHEN 'discount_code' = ANY (c.reasons) THEN 'code'
            WHEN EXISTS (SELECT 1 FROM call_tasks t WHERE t.journey_id = c.journey_id AND t.target = 'human')
              OR EXISTS (SELECT 1 FROM calls k WHERE k.journey_id = c.journey_id AND k.mode = 'human_bridge') THEN 'human'
            ELSE 'ai_call' END AS channel,
          count(*) AS orders, COALESCE(sum(c.order_amount_billing_minor), 0) AS rev
        FROM credits c WHERE c.status = 'credited' AND c.evaluated_at >= ${from} AND c.evaluated_at <= ${now}
        GROUP BY 1`.execute(tx)
      ).rows;
      const channels = (['link', 'ai_call', 'human', 'code'] as const).map((c) => {
        const r = ch.find((x) => x.channel === c);
        return { channel: c, orders: Number(r?.orders ?? 0), revenueMinor: Number(r?.rev ?? 0) };
      });

      /* ---- needs attention: only what someone should act on now ---- */
      const att = (
        await sql<{
          closers: number;
          soon: number;
          failed: number;
          topic: string | null;
          attempts: number | null;
          err: string | null;
        }>`
        SELECT
          (SELECT count(*)::int FROM call_tasks WHERE target = 'human' AND status IN ('pending', 'in_progress')) AS closers,
          (SELECT count(*)::int FROM call_tasks WHERE target = 'human' AND status IN ('pending', 'in_progress')
             AND not_after > ${now} AND not_after <= ${new Date(now.getTime() + 6 * 3_600_000)}) AS soon,
          (SELECT count(*)::int FROM webhook_events WHERE status = 'failed') AS failed,
          f.topic, f.attempts, f.last_error AS err
        FROM (SELECT 1) one LEFT JOIN LATERAL (SELECT topic, attempts, last_error FROM webhook_events
          WHERE status = 'failed' ORDER BY received_at DESC LIMIT 1) f ON true`.execute(tx)
      ).rows[0]!;
      const attention: AttentionItem[] = [];
      if (att.closers > 0)
        attention.push({ kind: 'closers', count: att.closers, closingSoon: att.soon });
      if (att.failed > 0)
        attention.push({
          kind: 'failed_webhooks',
          count: att.failed,
          topic: att.topic ?? '',
          attempts: att.attempts ?? 0,
          lastError: att.err,
        });
      if (wallet.balanceMinor <= 0 || (runwayDays !== null && runwayDays < 14))
        attention.push({ kind: 'low_wallet', runwayDays, balanceMinor: wallet.balanceMinor });

      /* ---- live activity: the latest moments worth seeing, first names only ---- */
      const ev = (
        await sql<{
          id: string;
          journey_id: string;
          type: string;
          created_at: Date;
          amount: string | null;
          reasons: string[] | null;
        }>`
        SELECT e.id, e.journey_id, e.type, e.created_at, o.total_minor AS amount, c.reasons
        FROM journey_events e
        JOIN recovery_journeys j ON j.id = e.journey_id
        LEFT JOIN orders o ON e.type = 'recovered' AND o.id = j.recovered_order_id
        LEFT JOIN credits c ON e.type = 'recovered' AND c.order_id = j.recovered_order_id
        WHERE e.type IN ('recovered', 'link_clicked', 'human_requested', 'opted_out', 'reply_received')
          AND e.created_at <= ${now}
        ORDER BY e.created_at DESC, e.id DESC LIMIT 8`.execute(tx)
      ).rows;
      const shopper = await shoppersByJourney(
        tx,
        ev.map((e) => e.journey_id),
      );
      const KIND: Record<string, ActivityItem['kind']> = {
        recovered: 'recovered',
        link_clicked: 'clicked',
        human_requested: 'handoff',
        opted_out: 'opted_out',
        reply_received: 'replied',
      };
      const via = (r: string[] | null) =>
        !r
          ? null
          : r.includes('link_click')
            ? 'cart link'
            : r.includes('discount_code')
              ? 'code'
              : r.includes('answered_call')
                ? 'call'
                : null;
      const activity: ActivityItem[] = ev.map((e) => ({
        id: Number(e.id),
        journeyId: e.journey_id,
        kind: KIND[e.type]!,
        firstName: shopper(e.journey_id).firstName,
        amountMinor: e.amount === null ? null : Number(e.amount),
        via: via(e.reasons),
        at: new Date(e.created_at).toISOString(),
      }));

      const dailyVals = daily.rows.map((d) => Number(d.recovered));
      const maturingFrom = new Date(now.getTime() - 2 * DAY).toISOString().slice(0, 10);
      return {
        range,
        currency: wallet.currency,
        recoveredThisWeekMinor: Number(w.cur),
        recoveredPrevWeekMinor: Number(w.prev),
        recoveredOrdersThisWeek: Number(w.orders),
        feesThisWeekMinor: Number(w.fees),
        wallet,
        kpis: {
          revenue: {
            value: Number(k.cur),
            prev: Number(k.prev),
            spark: bucket(sparkRows.map((r) => Number(r.rev))),
          },
          orders: {
            value: Number(k.orders),
            prev: Number(k.prev_orders),
            spark: bucket(sparkRows.map((r) => Number(r.orders))),
          },
          avgOrderMinor: Number(k.orders) ? Math.round(Number(k.cur) / Number(k.orders)) : null,
          runwayDays,
        },
        channels,
        attention,
        activity,
        daily: daily.rows.map((d, i) => ({
          date: d.day,
          recoveredMinor: Number(d.recovered),
          feesMinor: Number(d.fees),
          orders: Number(d.orders),
          maturing: d.day >= maturingFrom,
          avg7Minor:
            i < 6 ? null : Math.round(dailyVals.slice(i - 6, i + 1).reduce((a, b) => a + b, 0) / 7),
        })),
        funnel: {
          journeys: Number(f.journeys),
          contacted: Number(f.contacted),
          reached: Number(f.reached),
          engaged: Number(f.engaged),
          clicked: Number(f.clicked),
          recovered: Number(f.recovered),
          viaLink: Number(f.via_link),
          viaCode: Number(f.via_code),
          viaCall: Number(f.via_call),
        },
        lift: {
          absolute: lift.lift.absolute,
          ci95: lift.lift.ci95 as [number, number] | null,
          significant: lift.significant,
          insufficientData: lift.insufficientData,
          treatedRate: lift.treated.rate,
          holdoutRate: lift.holdout.rate,
        },
      };
    });
  });
}
