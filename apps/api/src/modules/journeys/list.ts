import { sql, type RawBuilder } from 'kysely';
import { rangeBounds, type JourneysQuery, type JourneyTab } from '@revenue-os/shared';
import type { z } from 'zod';
import type { JourneysQuery as Q } from '@revenue-os/shared';
import type { Tx } from '../../db/client.js';
import { decodeCursor, effectiveDir, keysetWhere, pageFrom } from '../../lib/paging.js';

type Query = z.output<typeof Q>;
export type { JourneysQuery };

/** A human closer task that is still open marks the journey as "waiting on closer". */
const WAITING = sql`EXISTS (SELECT 1 FROM call_tasks t WHERE t.journey_id = j.id AND t.target = 'human' AND t.status IN ('pending', 'in_progress'))`;

/** Tab bucket of a journey, as SQL. Ended / bought-first journeys have no tab (null). */
export const STAGE = sql<string | null>`CASE
  WHEN j.is_holdout THEN 'holdout'
  WHEN j.status = 'recovered' THEN 'recovered'
  WHEN j.status = 'opted_out' THEN 'stopped'
  WHEN j.status IN ('scheduled', 'active') AND ${WAITING} THEN 'waiting_closer'
  WHEN j.status IN ('scheduled', 'active') THEN 'in_progress'
  ELSE NULL END`;

/** Latest consent ledger entry for the checkout's phone and channel is a grant. */
const consentFor = (
  channel: 'sms' | 'voice',
) => sql`(SELECT e.action = 'granted' FROM consent_events e
  WHERE e.phone_e164 = c.phone_e164 AND e.channel = ${channel}
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) IS TRUE`;

const SORT: Record<Query['sort'], RawBuilder<unknown>> = {
  started: sql`(extract(epoch FROM j.started_at) * 1000)::bigint`,
  cart: sql`coalesce(c.total_minor, 0)::bigint`,
  next_step: sql`coalesce((extract(epoch FROM j.next_step_at) * 1000)::bigint, 9000000000000000)`,
};

/** Filters shared by the page query and the counts (every filter except the tab). */
function filters(q: Query, now: Date): RawBuilder<unknown>[] {
  const { from } = rangeBounds(q.range, now);
  const w: RawBuilder<unknown>[] = [sql`j.started_at >= ${from}`, sql`j.started_at <= ${now}`];
  if (q.status) w.push(sql`j.status = ${q.status}`);
  if (q.minCartMinor !== undefined) w.push(sql`c.total_minor >= ${q.minCartMinor}`);
  if (q.maxCartMinor !== undefined) w.push(sql`c.total_minor <= ${q.maxCartMinor}`);
  if (q.nextStep === 'sms') w.push(sql`j.next_step IN ('sms1', 'sms2')`);
  if (q.nextStep === 'voice') w.push(sql`j.next_step = 'voice'`);
  if (q.nextStep === 'human') w.push(WAITING);
  if (q.nextStep === 'none') w.push(sql`j.next_step IS NULL`);
  if (q.consent === 'sms') w.push(consentFor('sms'));
  if (q.consent === 'voice') w.push(consentFor('voice'));
  if (q.consent === 'none') w.push(sql`NOT ${consentFor('sms')} AND NOT ${consentFor('voice')}`);
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    w.push(
      sql`(c.external_id ILIKE ${like} OR c.display_name ILIKE ${like} OR cu.first_name ILIKE ${like})`,
    );
  }
  return w;
}

const and = (parts: RawBuilder<unknown>[]) => sql.join(parts, sql` AND `);

export async function listJourneyIds(tx: Tx, q: Query, now: Date) {
  const base = filters(q, now);
  const where = [...base];
  if (q.tab !== 'all') where.push(sql`(${STAGE}) = ${q.tab}`);
  const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
  const sortExpr = SORT[q.sort];
  if (cursor) where.push(keysetWhere(sortExpr, sql`j.id`, cursor, q.dir));
  const dir = effectiveDir(q.dir, cursor) === 'asc' ? sql`ASC` : sql`DESC`;
  const from = sql`recovery_journeys j JOIN checkouts c ON c.id = j.checkout_id LEFT JOIN customers cu ON cu.id = c.customer_id`;

  const [rows, counts] = await Promise.all([
    sql<{ id: string; s: string; stage: string | null }>`
      SELECT j.id, ${sortExpr}::text AS s, ${STAGE} AS stage FROM ${from}
      WHERE ${and(where)} ORDER BY ${sortExpr} ${dir}, j.id ${dir} LIMIT ${q.limit + 1}`.execute(
      tx,
    ),
    sql<{ stage: string | null; n: number }>`
      SELECT ${STAGE} AS stage, count(*)::int AS n FROM ${from} WHERE ${and(base)} GROUP BY 1`.execute(
      tx,
    ),
  ]);
  const page = pageFrom(rows.rows, { limit: q.limit, cursor, key: (r) => [Number(r.s), r.id] });
  const c: Record<JourneyTab, number> = {
    all: 0,
    in_progress: 0,
    waiting_closer: 0,
    recovered: 0,
    holdout: 0,
    stopped: 0,
  };
  for (const r of counts.rows) {
    c.all += r.n;
    if (r.stage) c[r.stage as JourneyTab] += r.n;
  }
  return { ...page, counts: c, total: q.tab === 'all' ? c.all : c[q.tab] };
}
