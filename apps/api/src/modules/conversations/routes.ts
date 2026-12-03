import { sql, type RawBuilder } from 'kysely';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ConversationsQuery,
  rangeBounds,
  type ConversationDetailResponse,
  type ConversationEntry,
  type ConversationsResponse,
  type ConversationSummary,
} from '@revenue-os/shared';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { AppError, parse } from '../../lib/errors.js';
import { decodeCursor, effectiveDir, keysetWhere, pageFrom } from '../../lib/paging.js';
import { checkoutNumber } from '../journeys/checkout-number.js';
import { shoppersByJourney } from '../journeys/shopper.js';

/**
 * Inbox: one conversation per journey that reached the shopper (a text either way or a call).
 * Holdout journeys are never contacted, so they never appear here.
 */
const ACTIVITY = sql`(
  SELECT journey_id, created_at AS at, 'sms_out' AS kind FROM outbound_messages
    WHERE journey_id IS NOT NULL AND status IN ('sent', 'delivered')
  UNION ALL SELECT journey_id, received_at, 'sms_in' FROM inbound_messages WHERE journey_id IS NOT NULL
  UNION ALL SELECT journey_id, created_at, 'call' FROM calls
)`;

// Strongest real event first; NULL when nothing happened yet (no "no reply" chip).
const OUTCOME = sql<string | null>`CASE
  WHEN j.status = 'opted_out' THEN 'stop'
  WHEN a.ins > 0 THEN 'replied'
  WHEN EXISTS (SELECT 1 FROM calls k WHERE k.journey_id = j.id AND k.status = 'completed' AND k.answered_by = 'human' AND k.turns > 0) THEN 'talked'
  WHEN EXISTS (SELECT 1 FROM calls k WHERE k.journey_id = j.id AND k.status = 'voicemail') THEN 'voicemail'
  WHEN EXISTS (SELECT 1 FROM calls k WHERE k.journey_id = j.id AND k.status = 'no_answer') THEN 'no_answer'
  END`;

const LAST = sql`(extract(epoch FROM a.last_at) * 1000)::bigint`;

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

type Q = z.output<typeof ConversationsQuery>;

function base(q: Q, now: Date) {
  const { from } = rangeBounds(q.range, now);
  const where: RawBuilder<unknown>[] = [sql`a.last_at >= ${from}`, sql`a.last_at <= ${now}`];
  if (q.channel === 'sms') where.push(sql`a.texts > 0`);
  if (q.channel === 'call') where.push(sql`a.calls > 0`);
  if (q.outcome) where.push(sql`(${OUTCOME}) = ${q.outcome}`);
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, (m: string) => `\\${m}`)}%`;
    where.push(
      sql`(c.external_id ILIKE ${like} OR c.display_name ILIKE ${like} OR cu.first_name ILIKE ${like})`,
    );
  }
  return where;
}

const FROM = sql`(
    SELECT journey_id, max(at) AS last_at,
      count(*) FILTER (WHERE kind <> 'call')::int AS texts,
      count(*) FILTER (WHERE kind = 'sms_in')::int AS ins,
      count(*) FILTER (WHERE kind = 'call')::int AS calls
    FROM ${ACTIVITY} x GROUP BY journey_id
  ) a
  JOIN recovery_journeys j ON j.id = a.journey_id
  JOIN checkouts c ON c.id = j.checkout_id
  LEFT JOIN customers cu ON cu.id = c.customer_id`;

type Row = {
  id: string;
  s: string;
  external_id: string;
  display_name: string | null;
  last_at: Date;
  texts: number;
  calls: number;
  outcome: ConversationSummary['outcome'];
  last_kind: ConversationSummary['lastKind'] | null;
  last_body: string | null;
  last_outcome: string | null;
};

async function summarize(tx: Tx, rows: Row[]): Promise<ConversationSummary[]> {
  const shopper = await shoppersByJourney(
    tx,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    id: r.id,
    checkoutExternalId: r.external_id,
    checkoutNumber: checkoutNumber(r.display_name, r.external_id),
    shopper: shopper(r.id),
    channels: [
      ...(r.texts > 0 ? (['sms'] as const) : []),
      ...(r.calls > 0 ? (['call'] as const) : []),
    ],
    lastAt: iso(r.last_at)!,
    lastKind: r.last_kind ?? 'sms_out',
    preview:
      r.last_kind === 'call'
        ? `AI call${r.last_outcome ? ` · ${r.last_outcome.replace(/_/g, ' ')}` : ''}`
        : (r.last_body ?? '').slice(0, 140),
    outcome: r.outcome,
    messageCount: r.texts,
    callCount: r.calls,
  }));
}

const SELECT = sql`j.id, ${LAST}::text AS s, c.external_id, c.display_name, a.last_at, a.texts, a.calls, ${OUTCOME} AS outcome,
  l.kind AS last_kind, l.body AS last_body, l.outcome AS last_outcome`;
const LAST_ITEM = sql`LEFT JOIN LATERAL (
    SELECT kind, body, outcome FROM (
      SELECT created_at AS at, 'sms_out' AS kind, body, NULL::text AS outcome FROM outbound_messages
        WHERE journey_id = j.id AND status IN ('sent', 'delivered')
      UNION ALL SELECT received_at, 'sms_in', body, NULL FROM inbound_messages WHERE journey_id = j.id
      UNION ALL SELECT created_at, 'call', NULL, outcome FROM calls WHERE journey_id = j.id
    ) z ORDER BY at DESC LIMIT 1) l ON true`;

export async function conversationRoutes(
  app: FastifyInstance,
  { db, clock = () => new Date() }: { db: Db; clock?: () => Date },
): Promise<void> {
  const ctx = (req: FastifyRequest) => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
  const read = { preHandler: app.requireRole('owner', 'admin', 'agent') };

  app.get('/conversations', read, async (req): Promise<ConversationsResponse> => {
    const q = parse(ConversationsQuery, req.query);
    return withContext(db, ctx(req), async (tx) => {
      const where = base(q, clock());
      const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
      const paged = cursor ? [...where, keysetWhere(LAST, sql`j.id`, cursor, q.dir)] : where;
      const dir = effectiveDir(q.dir, cursor) === 'asc' ? sql`ASC` : sql`DESC`;
      const [rows, total] = await Promise.all([
        sql<Row>`SELECT ${SELECT} FROM ${FROM} ${LAST_ITEM}
          WHERE ${sql.join(paged, sql` AND `)} ORDER BY ${LAST} ${dir}, j.id ${dir} LIMIT ${q.limit + 1}`.execute(
          tx,
        ),
        sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM ${FROM} WHERE ${sql.join(where, sql` AND `)}`.execute(tx),
      ]);
      const p = pageFrom(rows.rows, { limit: q.limit, cursor, key: (r) => [Number(r.s), r.id] });
      return {
        items: await summarize(tx, p.rows),
        nextCursor: p.nextCursor,
        prevCursor: p.prevCursor,
        total: total.rows[0]?.n ?? 0,
      };
    });
  });

  app.get('/conversations/:id', read, async (req): Promise<ConversationDetailResponse> => {
    const { id } = parse(z.object({ id: z.string().uuid() }).strict(), req.params);
    return withContext(db, ctx(req), async (tx) => {
      const { rows } =
        await sql<Row>`SELECT ${SELECT} FROM ${FROM} ${LAST_ITEM} WHERE j.id = ${id}`.execute(tx);
      if (!rows[0]) throw new AppError('NOT_FOUND', 'Conversation not found');
      const [conversation] = await summarize(tx, rows);
      const { rows: texts } = await sql<{
        id: string;
        direction: 'out' | 'in';
        body: string;
        status: string;
        at: Date;
      }>`
        SELECT id::text, 'out' AS direction, body, status, created_at AS at FROM outbound_messages
          WHERE journey_id = ${id} AND status IN ('sent', 'delivered', 'failed')
        UNION ALL SELECT id::text, 'in', body, 'received', received_at FROM inbound_messages WHERE journey_id = ${id}`.execute(
        tx,
      );
      const calls = await tx
        .selectFrom('calls')
        .select(['id', 'mode', 'provider', 'status', 'outcome', 'created_at'])
        .where('journey_id', '=', id)
        .execute();
      const turns = calls.length
        ? await tx
            .selectFrom('call_turns')
            .select(['call_id', 'seq', 'speaker', 'text', 'created_at'])
            .where(
              'call_id',
              'in',
              calls.map((c) => c.id),
            )
            .orderBy('seq')
            .execute()
        : [];
      const entries: ConversationEntry[] = [
        ...texts.map((t) => ({ kind: 'sms' as const, ...t, at: iso(t.at)! })),
        ...calls.map((c) => ({
          kind: 'call' as const,
          id: c.id,
          mode: c.mode,
          provider: c.provider,
          status: c.status,
          outcome: c.outcome,
          at: iso(c.created_at)!,
          turns: turns
            .filter((t) => t.call_id === c.id)
            .map((t) => ({ seq: t.seq, speaker: t.speaker, text: t.text, at: iso(t.created_at) })),
        })),
      ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
      return { conversation: conversation!, entries };
    });
  });
}
