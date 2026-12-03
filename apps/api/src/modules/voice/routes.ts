import { useSimulated } from '../journeys/settings.js';
import { shoppersByJourney } from '../journeys/shopper.js';
import { HumanQueueQuery, type HumanQueueResponse, type ShopperInfo } from '@revenue-os/shared';
import { sql } from 'kysely';
import { decodeCursor, effectiveDir, keysetWhere, pageFrom } from '../../lib/paging.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { E164 } from '@revenue-os/shared';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, parse } from '../../lib/errors.js';
import { maskPhone } from '../../lib/pii.js';
import type { Queue } from '../../queue/queue.js';
import { canContact, effectiveConsentState, recordConsent } from '../compliance/consent.js';
import { candidateZones, isAllowedAt } from '../compliance/quiet-hours.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { journeyEvent } from '../journeys/events.js';
import { getSettings } from '../journeys/settings.js';
import { onAnswered, onCallStatus, onSpeech, type VoiceResponse } from './core.js';

type Clock = () => Date;
const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/* ------------------------------- Twilio voice ------------------------------ */

export function toTwiml(
  r: VoiceResponse,
  opts: { actionUrl: string; language: string; voice: string },
): string {
  const say = r.say
    ? `<Say voice="${xml(opts.voice)}" language="${xml(opts.language)}">${xml(r.say)}</Say>`
    : '';
  const body = r.gather
    ? `<Gather input="speech" action="${xml(opts.actionUrl)}" method="POST" speechTimeout="auto" language="${xml(opts.language)}" actionOnEmptyResult="true">${say}</Gather>`
    : `${say}${r.hangup ? '<Hangup/>' : ''}`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
}

/** Registered inside the /webhooks/twilio plugin (form parser + signature check). */
export async function twilioVoiceRoutes(
  app: FastifyInstance,
  {
    db,
    queue,
    deps,
    verified,
    clock = () => new Date(),
  }: {
    db: Db;
    queue: Queue;
    deps: JourneyDeps;
    verified: (req: FastifyRequest) => Record<string, string>;
    clock?: () => Date;
  },
) {
  const noLimit = { config: { rateLimit: false } } as const;
  const callIdOf = (req: FastifyRequest) =>
    parse(z.object({ callId: z.string().uuid() }).strict(), req.query).callId;
  const send = (reply: import('fastify').FastifyReply, r: VoiceResponse, callId: string) =>
    reply
      .code(200)
      .header('content-type', 'text/xml; charset=utf-8')
      .send(
        toTwiml(r, {
          actionUrl: `${deps.env.WEBHOOK_BASE_URL}/webhooks/twilio/voice/turn?callId=${callId}`,
          language: deps.env.VOICE_LANGUAGE,
          voice: deps.env.VOICE_TTS,
        }),
      );

  app.post('/voice/answer', noLimit, async (req, reply) => {
    const p = verified(req);
    const callId = callIdOf(req);
    const by =
      (p.AnsweredBy ?? 'human').startsWith('machine') || p.AnsweredBy === 'fax'
        ? 'machine'
        : p.AnsweredBy === 'unknown'
          ? 'unknown'
          : 'human';
    return send(reply, await onAnswered(db, deps, { callId, answeredBy: by }, clock()), callId);
  });

  app.post('/voice/turn', noLimit, async (req, reply) => {
    const p = verified(req);
    const callId = callIdOf(req);
    return send(
      reply,
      await onSpeech(db, queue, deps, { callId, text: p.SpeechResult ?? '' }, clock()),
      callId,
    );
  });

  app.post('/voice/status', noLimit, async (req, reply) => {
    const p = verified(req);
    await onCallStatus(db, { callId: callIdOf(req), status: p.CallStatus ?? '' }, clock());
    return reply.code(204).send();
  });

  // Human bridge: Twilio first rings the closer, then this TwiML dials the customer.
  app.post('/voice/bridge', noLimit, async (req, reply) => {
    verified(req);
    const callId = callIdOf(req);
    const { rows } = await (
      await import('kysely')
    ).sql<{ tenant_id: string }>`SELECT * FROM call_tenant(${callId}::uuid)`.execute(db);
    const tenantId = rows[0]?.tenant_id;
    const to = tenantId
      ? await withContext(db, { tenantId, userId: null }, async (tx) => {
          const c = await tx
            .selectFrom('calls')
            .select(['to_e164', 'mode'])
            .where('id', '=', callId)
            .executeTakeFirst();
          if (!c || c.mode !== 'human_bridge') return null;
          return (await canContact(tx, c.to_e164, 'voice', deps.env.PII_PEPPER)) ? c.to_e164 : null;
        })
      : null;
    const body = to
      ? `<Say>Connecting you to the customer.</Say><Dial callerId="${xml(deps.env.TWILIO_FROM_NUMBER)}" timeout="30"><Number>${xml(to)}</Number></Dial>`
      : '<Say>This call can no longer be placed.</Say><Hangup/>';
    return reply
      .code(200)
      .header('content-type', 'text/xml; charset=utf-8')
      .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
  });
}

/* ------------------------- calls, closers, simulator ----------------------- */

const HumanOutcome = z.enum([
  'reached_will_buy',
  'reached_not_interested',
  'no_answer',
  'voicemail',
  'do_not_call',
  'wrong_number',
]);

export async function voiceApiRoutes(
  app: FastifyInstance,
  { db, queue, deps, clock }: { db: Db; queue: Queue; deps: JourneyDeps; clock: Clock },
) {
  const ctx = (req: FastifyRequest) => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
  const meta = (req: FastifyRequest) => ({
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  const read = { preHandler: app.requireRole('owner', 'admin', 'agent') };
  const manage = { preHandler: app.requireRole('owner', 'admin') };
  const idParam = (req: FastifyRequest) =>
    parse(z.object({ id: z.string().uuid() }).strict(), req.params).id;

  app.get('/settings/features', read, async () => ({ humanBridge: deps.env.HUMAN_BRIDGE_ENABLED }));

  /* ---- calls + transcripts ---- */
  const callSummary =
    (shopper: (journeyId: string) => ShopperInfo) =>
    (c: {
      id: string;
      mode: string;
      provider: string;
      status: string;
      outcome: string | null;
      to_e164: string;
      turns: number;
      created_at: Date | string;
      journey_id: string;
    }) => ({
      id: c.id,
      journeyId: c.journey_id,
      mode: c.mode,
      provider: c.provider,
      status: c.status,
      outcome: c.outcome,
      turns: c.turns,
      phoneMasked: maskPhone(c.to_e164),
      createdAt: iso(c.created_at),
      shopper: shopper(c.journey_id),
    });
  const callCols = [
    'id',
    'journey_id',
    'mode',
    'provider',
    'status',
    'outcome',
    'to_e164',
    'turns',
    'created_at',
  ] as const;

  app.get('/calls', read, async (req) => {
    const rows = await withContext(db, ctx(req), (tx) =>
      tx
        .selectFrom('calls')
        .select([...callCols])
        .orderBy('created_at', 'desc')
        .limit(50)
        .execute()
        .then(async (rows) => ({
          rows,
          shopper: await shoppersByJourney(
            tx,
            rows.map((r) => r.journey_id),
          ),
        })),
    );
    return { calls: rows.rows.map(callSummary(rows.shopper)) };
  });

  app.get('/calls/:id', read, async (req) => {
    const id = idParam(req);
    return withContext(db, ctx(req), async (tx) => {
      const c = await tx
        .selectFrom('calls')
        .select([...callCols])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!c) throw new AppError('NOT_FOUND', 'Call not found');
      const turns = await tx
        .selectFrom('call_turns')
        .select(['seq', 'speaker', 'text', 'created_at'])
        .where('call_id', '=', id)
        .orderBy('seq')
        .execute();
      return {
        call: callSummary(await shoppersByJourney(tx, [c.journey_id]))(c),
        turns: turns.map((t) => ({
          seq: t.seq,
          speaker: t.speaker,
          text: t.text,
          at: iso(t.created_at),
        })),
      };
    });
  });

  /* ---- simulator (same core as Twilio) ---- */
  const simulatedCall = async (req: FastifyRequest, id: string) =>
    withContext(db, ctx(req), async (tx) => {
      const c = await tx
        .selectFrom('calls')
        .select(['provider'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!c) throw new AppError('NOT_FOUND', 'Call not found');
      if (c.provider !== 'simulated')
        throw new AppError('CONFLICT', 'Only simulated calls can be driven from the simulator');
    });

  app.post('/simulator/calls/:id/answer', manage, async (req) => {
    const id = idParam(req);
    const { answeredBy } = parse(
      z.object({ answeredBy: z.enum(['human', 'machine']) }).strict(),
      req.body,
    );
    await simulatedCall(req, id);
    return onAnswered(db, deps, { callId: id, answeredBy }, clock());
  });

  app.post('/simulator/calls/:id/say', manage, async (req) => {
    const id = idParam(req);
    const { text } = parse(z.object({ text: z.string().max(1000) }).strict(), req.body);
    await simulatedCall(req, id);
    return onSpeech(db, queue, deps, { callId: id, text }, clock());
  });

  app.post('/simulator/calls/:id/hangup', manage, async (req, reply) => {
    const id = idParam(req);
    await simulatedCall(req, id);
    await onCallStatus(db, { callId: id, status: 'completed' }, clock());
    return reply.code(204).send();
  });

  /* ---- human closers ---- */
  app.get('/human-queue', read, async (req): Promise<HumanQueueResponse> => {
    const q = parse(HumanQueueQuery, req.query);
    const now = clock();
    return withContext(db, ctx(req), async (tx) => {
      const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
      // open call windows first, then the chosen column; encoded as one sortable text key
      const OPEN = sql`(t.not_before <= ${now} AND t.not_after > ${now})`;
      const ITEMS = sql`coalesce((SELECT sum(CASE WHEN jsonb_typeof(li->'quantity') = 'number' AND (li->>'quantity')::int > 0
        THEN (li->>'quantity')::int ELSE 1 END) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.line_items) = 'array'
        THEN c.line_items ELSE '[]'::jsonb END) li), 0)`;
      const col = {
        window: sql`lpad(((extract(epoch FROM t.not_before))::bigint)::text, 12, '0')`,
        cart: sql`lpad(coalesce(c.total_minor, 0)::text, 14, '0')`,
        items: sql`lpad((${ITEMS})::text, 6, '0')`,
        reason: sql`t.reason`,
      }[q.sort];
      // ascending = open first; the group flag flips with dir so open windows always lead
      const KEY = sql`((CASE WHEN ${OPEN} THEN ${q.dir === 'asc' ? '0' : '1'} ELSE ${q.dir === 'asc' ? '1' : '0'} END) || ':' || ${col}) COLLATE "C"`;
      const where = [sql`t.target = 'human'`, sql`t.status IN ('pending', 'in_progress')`];
      const paged = cursor ? [...where, keysetWhere(KEY, sql`t.id`, cursor, q.dir)] : where;
      const dir = effectiveDir(q.dir, cursor) === 'asc' ? sql`ASC` : sql`DESC`;
      const FROM = sql`call_tasks t JOIN recovery_journeys j ON j.id = t.journey_id JOIN checkouts c ON c.id = j.checkout_id`;
      const [rows, total] = await Promise.all([
        sql<{
          id: string;
          journey_id: string;
          reason: string;
          status: string;
          not_before: Date;
          not_after: Date;
          to_e164: string;
          assigned_user_id: string | null;
          attempts: number;
          total_minor: string | null;
          currency: string | null;
          open: boolean;
          k: string;
        }>`SELECT t.id, t.journey_id, t.reason, t.status, t.not_before, t.not_after, t.to_e164, t.assigned_user_id,
            t.attempts, c.total_minor, c.currency, ${OPEN} AS open, ${KEY} AS k
          FROM ${FROM} WHERE ${sql.join(paged, sql` AND `)} ORDER BY ${KEY} ${dir}, t.id ${dir} LIMIT ${q.limit + 1}`.execute(
          tx,
        ),
        sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM ${FROM} WHERE ${sql.join(where, sql` AND `)}`.execute(tx),
      ]);
      const p = pageFrom(rows.rows, { limit: q.limit, cursor, key: (r) => [r.k, r.id] });
      const shopper = await shoppersByJourney(
        tx,
        p.rows.map((r) => r.journey_id),
      );
      return {
        items: p.rows.map((r) => ({
          id: r.id,
          journeyId: r.journey_id,
          reason: r.reason,
          status: r.status,
          notBefore: iso(r.not_before)!,
          notAfter: iso(r.not_after)!,
          phoneMasked: maskPhone(r.to_e164),
          claimedBy: r.assigned_user_id,
          attempts: r.attempts,
          totalMinor: r.total_minor === null ? null : Number(r.total_minor),
          shopper: shopper(r.journey_id),
          currency: r.currency,
          windowOpen: r.open,
        })),
        nextCursor: p.nextCursor,
        prevCursor: p.prevCursor,
        total: total.rows[0]?.n ?? 0,
      };
    });
  });

  const taskWithJourney = (tx: Tx, id: string) =>
    tx
      .selectFrom('call_tasks as t')
      .innerJoin('recovery_journeys as j', 'j.id', 't.journey_id')
      .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
      .select([
        't.id',
        't.status',
        't.target',
        't.to_e164',
        't.assigned_user_id',
        't.journey_id',
        'j.status as journey_status',
        'j.expires_at',
        'c.country_code',
        'c.province_code',
        'c.total_minor',
        'c.currency',
        'c.recovery_url',
      ])
      .where('t.id', '=', id)
      .forUpdate('t')
      .executeTakeFirst();

  const zonesOf = (t: {
    to_e164: string;
    country_code: string | null;
    province_code: string | null;
  }) =>
    candidateZones({
      phoneE164: t.to_e164,
      countryCode: t.country_code,
      province: t.province_code,
    });

  app.post('/call-tasks/:id/claim', read, async (req) => {
    const id = idParam(req);
    const now = clock();
    return withContext(db, ctx(req), async (tx) => {
      const t = await taskWithJourney(tx, id);
      if (!t || t.target !== 'human') throw new AppError('NOT_FOUND', 'Task not found');
      if (t.status !== 'pending') throw new AppError('CONFLICT', 'Task already claimed or closed');
      if (!['active', 'holdout', 'scheduled'].includes(t.journey_status))
        throw new AppError('CONFLICT', 'Journey has ended');
      if (!(await canContact(tx, t.to_e164, 'voice', deps.env.PII_PEPPER)))
        throw new AppError('CONFLICT', 'Customer has no voice consent');
      if (!isAllowedAt(now, zonesOf(t)))
        throw new AppError(
          'CONFLICT',
          "It's outside 9 am to 9 pm in the shopper's time zone. Try again when their call window opens.",
        );
      await tx
        .updateTable('call_tasks')
        .set({
          status: 'in_progress',
          assigned_user_id: req.auth!.userId,
          claimed_at: now,
          updated_at: now,
        })
        .where('id', '=', id)
        .execute();
      // The full number is revealed only to the claimer, and audited.
      await audit(tx, {
        tenantId: req.auth!.tenantId,
        actorUserId: req.auth!.userId,
        action: 'call_task.claimed',
        target: `call_task:${id}`,
        meta: { phone_revealed: true },
        ...meta(req),
      });
      await journeyEvent(tx, req.auth!.tenantId!, t.journey_id, 'human_claimed');
      return {
        taskId: id,
        phone: t.to_e164,
        cart: {
          totalMinor: t.total_minor === null ? null : Number(t.total_minor),
          currency: t.currency,
          recoveryUrl: t.recovery_url,
        },
        consent: await effectiveConsentState(tx, t.to_e164, deps.env.PII_PEPPER),
      };
    });
  });

  const requireClaimer = (
    t: { assigned_user_id: string | null; status: string } | undefined,
    userId: string,
  ) => {
    if (!t) throw new AppError('NOT_FOUND', 'Task not found');
    if (t.status !== 'in_progress' || t.assigned_user_id !== userId)
      throw new AppError('FORBIDDEN', 'Only the closer who claimed this task can do that');
  };

  app.post('/call-tasks/:id/release', read, async (req, reply) => {
    const id = idParam(req);
    await withContext(db, ctx(req), async (tx) => {
      const t = await taskWithJourney(tx, id);
      requireClaimer(t, req.auth!.userId);
      await tx
        .updateTable('call_tasks')
        .set({ status: 'pending', assigned_user_id: null, claimed_at: null, updated_at: clock() })
        .where('id', '=', id)
        .execute();
    });
    return reply.code(204).send();
  });

  app.post('/call-tasks/:id/outcome', read, async (req) => {
    const id = idParam(req);
    const body = parse(
      z
        .object({
          outcome: HumanOutcome,
          notes: z.string().trim().max(2000).optional(),
          retryAt: z.string().datetime({ offset: true }).optional(),
        })
        .strict(),
      req.body,
    );
    const now = clock();
    return withContext(db, ctx(req), async (tx) => {
      const t = await taskWithJourney(tx, id);
      requireClaimer(t, req.auth!.userId);
      const retry = body.retryAt ? new Date(body.retryAt) : null;
      if (retry) {
        if (!['no_answer', 'voicemail'].includes(body.outcome))
          throw new AppError('VALIDATION_ERROR', 'retryAt only applies to no_answer/voicemail');
        if (retry <= now || retry >= new Date(t!.expires_at) || !isAllowedAt(retry, zonesOf(t!))) {
          throw new AppError(
            'VALIDATION_ERROR',
            "retryAt must be in the future, inside the journey window and the customer's 09:00-21:00",
          );
        }
      }
      if (body.outcome === 'do_not_call') {
        await recordConsent(tx, req.auth!.tenantId!, {
          phone: t!.to_e164,
          channel: 'voice',
          action: 'revoked',
          source: 'human_closer',
          occurredAt: now,
          evidence: { call_task_id: id, closer: req.auth!.userId },
        });
      }
      await tx
        .updateTable('call_tasks')
        .set((eb) => ({
          outcome: body.outcome,
          notes: body.notes ?? null,
          attempts: eb('attempts', '+', 1),
          updated_at: now,
          ...(retry
            ? { status: 'pending', assigned_user_id: null, claimed_at: null, not_before: retry }
            : { status: 'done', completed_at: now }),
        }))
        .where('id', '=', id)
        .execute();
      await journeyEvent(tx, req.auth!.tenantId!, t!.journey_id, 'human_outcome', {
        outcome: body.outcome,
        retry: !!retry,
      });
      await audit(tx, {
        tenantId: req.auth!.tenantId,
        actorUserId: req.auth!.userId,
        action: 'call_task.outcome',
        target: `call_task:${id}`,
        meta: { outcome: body.outcome },
        ...meta(req),
      });
      return { status: retry ? 'rescheduled' : 'done' };
    });
  });

  // Real bridging (agent phone <-> customer) behind HUMAN_BRIDGE_ENABLED (user decision 3).
  app.post('/call-tasks/:id/bridge', read, async (req, reply) => {
    if (!deps.env.HUMAN_BRIDGE_ENABLED) throw new AppError('CONFLICT', 'Call bridging is disabled');
    const id = idParam(req);
    const { agentPhone } = parse(z.object({ agentPhone: E164 }).strict(), req.body);
    const now = clock();
    const placed = await withContext(db, ctx(req), async (tx) => {
      const t = await taskWithJourney(tx, id);
      requireClaimer(t, req.auth!.userId);
      if (!(await canContact(tx, t!.to_e164, 'voice', deps.env.PII_PEPPER)))
        throw new AppError('CONFLICT', 'Customer has no voice consent');
      if (!isAllowedAt(now, zonesOf(t!)))
        throw new AppError('CONFLICT', "Outside the customer's 09:00-21:00 window");
      const s = await getSettings(tx, req.auth!.tenantId!);
      const simulated = await useSimulated(tx, req.auth!.tenantId!, s, deps.env, deps.voice.twilio);
      const call = await tx
        .insertInto('calls')
        .values({
          tenant_id: req.auth!.tenantId!,
          call_task_id: id,
          journey_id: t!.journey_id,
          mode: 'human_bridge',
          provider: simulated ? 'simulated' : 'twilio',
          to_e164: t!.to_e164,
          agent_user_id: req.auth!.userId,
          status: simulated ? 'completed' : 'dialing',
          ...(simulated ? { ended_at: now } : {}),
        })
        .returning(['id', 'provider'])
        .executeTakeFirstOrThrow();
      await audit(tx, {
        tenantId: req.auth!.tenantId,
        actorUserId: req.auth!.userId,
        action: 'call_task.bridge',
        target: `call:${call.id}`,
        ...meta(req),
      });
      await journeyEvent(tx, req.auth!.tenantId!, t!.journey_id, 'human_bridge', {
        call_id: call.id,
        provider: call.provider,
      });
      return call;
    });
    if (placed.provider === 'twilio' && deps.voice.twilio) {
      const base = `${deps.env.WEBHOOK_BASE_URL}/webhooks/twilio/voice`;
      const r = await deps.voice.twilio.placeCall({
        to: agentPhone,
        answerUrl: `${base}/bridge?callId=${placed.id}`,
        statusUrl: `${base}/status?callId=${placed.id}`,
        machineDetection: false,
      });
      await withContext(db, ctx(req), (tx) =>
        tx
          .updateTable('calls')
          .set({ provider_call_sid: r.callSid, status: 'ringing' })
          .where('id', '=', placed.id)
          .execute(),
      );
    }
    return reply.code(202).send({ callId: placed.id });
  });
}
