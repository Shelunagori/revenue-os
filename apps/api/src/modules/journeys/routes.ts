import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  E164,
  isOrderedSettings,
  JourneySettings,
  JourneySettingsUpdate,
  JourneysQuery,
  ManualConsentBody,
  SimulateInboundBody,
  VOICE_ATTESTATION_STATEMENTS,
  VoiceAttestationBody,
  type VoiceAttestationState,
  type JourneyDetailResponse,
  type JourneysResponse,
  type JourneySummary,
  collapseEvents,
} from '@revenue-os/shared';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { shoppersByJourney } from './shopper.js';
import { checkoutNumber } from './checkout-number.js';
import { listJourneyIds, STAGE } from './list.js';
import { audit } from '../../lib/audit.js';
import { AppError, parse } from '../../lib/errors.js';
import { maskPhone } from '../../lib/pii.js';
import type { Queue } from '../../queue/queue.js';
import { activeAttestation, effectiveConsentState, recordConsent } from '../compliance/consent.js';
import { handleInbound } from '../messaging/inbound.js';
import type { JourneyDeps } from './deps.js';
import { advanceJourney, JOURNEY_QUEUES, windowOpensAt } from './engine.js';
import { sendMessage } from '../messaging/send.js';
import { journeyEvent } from './events.js';
import { getSettings, saveSettings } from './settings.js';
import { placeAiCall } from '../voice/core.js';

interface Opts {
  db: Db;
  queue: Queue;
  deps: JourneyDeps;
  clock?: () => Date;
}

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

async function summaries(
  tx: Tx,
  where: { id?: string; ids?: string[]; status?: string; limit: number },
): Promise<JourneySummary[]> {
  let q = tx
    .selectFrom('recovery_journeys as j')
    .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
    .select([
      'j.id',
      'j.status',
      'j.is_holdout',
      'j.next_step',
      'j.next_step_at',
      'j.started_at',
      'j.expires_at',
      'c.external_id',
      'c.display_name',
      'c.source',
      'c.total_minor',
      'c.currency',
      'c.phone_e164',
    ])
    .select(STAGE.as('stage'))
    .orderBy('j.created_at', 'desc')
    .limit(where.limit);
  if (where.id) q = q.where('j.id', '=', where.id);
  if (where.ids)
    q = q.where(
      'j.id',
      'in',
      where.ids.length ? where.ids : ['00000000-0000-0000-0000-000000000000'],
    );
  if (where.status) q = q.where('j.status', '=', where.status as never);
  const rows = await q.execute();
  const shopper = await shoppersByJourney(
    tx,
    rows.map((r) => r.id),
  );
  const ids = rows.map((r) => r.id);
  const counts = new Map<string, { texts: number; clicks: number; calls: number }>();
  if (ids.length) {
    const { rows: cs } = await sql<{ id: string; texts: number; clicks: number; calls: number }>`
      SELECT j.id,
        (SELECT count(*)::int FROM outbound_messages m WHERE m.journey_id = j.id AND m.status IN ('sent', 'delivered')) AS texts,
        (SELECT count(*)::int FROM link_clicks l WHERE l.journey_id = j.id AND NOT l.is_bot) AS clicks,
        (SELECT count(*)::int FROM calls c WHERE c.journey_id = j.id) AS calls
      FROM recovery_journeys j WHERE j.id = ANY(${ids}::uuid[])`.execute(tx);
    for (const c of cs) counts.set(c.id, { texts: c.texts, clicks: c.clicks, calls: c.calls });
  }
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    isHoldout: r.is_holdout,
    nextStep: r.next_step,
    nextStepAt: iso(r.next_step_at),
    startedAt: iso(r.started_at)!,
    expiresAt: iso(r.expires_at)!,
    checkout: {
      externalId: r.external_id,
      number: checkoutNumber(r.display_name, r.external_id),
      source: r.source,
      totalMinor: r.total_minor === null ? null : Number(r.total_minor),
      currency: r.currency,
      phoneMasked: r.phone_e164 ? maskPhone(r.phone_e164) : null,
    },
    shopper: shopper(r.id),
    contacts: counts.get(r.id) ?? { texts: 0, clicks: 0, calls: 0 },
    stage: (r.stage ?? null) as JourneySummary['stage'],
  }));
}

export async function journeyRoutes(
  app: FastifyInstance,
  { db, queue, deps, clock = () => new Date() }: Opts,
): Promise<void> {
  const ctx = (req: FastifyRequest) => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
  const meta = (req: FastifyRequest) => ({
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  const read = { preHandler: app.requireRole('owner', 'admin', 'agent') };
  const manage = { preHandler: app.requireRole('owner', 'admin') };
  const simulatedOnly = async (tx: Tx, tenantId: string) => {
    const s = await getSettings(tx, tenantId);
    if (!s.simulatedMode && !deps.env.SIMULATED_MODE_FORCE)
      throw new AppError('CONFLICT', 'Simulator is only available in simulated mode');
  };

  /* -------------------------------- settings ------------------------------- */
  app.get('/settings/journey', read, async (req) =>
    withContext(db, ctx(req), (tx) => getSettings(tx, req.auth!.tenantId!)),
  );

  app.put(
    '/settings/journey',
    { preHandler: [app.requireRole('owner', 'admin'), app.denyDemo] },
    async (req) => {
      const update = parse(JourneySettingsUpdate, req.body);
      return withContext(db, ctx(req), async (tx) => {
        const merged = JourneySettings.parse({
          ...(await getSettings(tx, req.auth!.tenantId!)),
          ...update,
        });
        if (!isOrderedSettings(merged))
          throw new AppError('VALIDATION_ERROR', 'delays must increase: sms1 < voice < sms2 < ttl');
        await saveSettings(tx, req.auth!.tenantId!, merged);
        await audit(tx, {
          tenantId: req.auth!.tenantId,
          actorUserId: req.auth!.userId,
          action: 'settings.journey_updated',
          meta: update,
          ...meta(req),
        });
        return merged;
      });
    },
  );

  /* ------------------------ merchant voice attestation ----------------------- */
  const owner = { preHandler: [app.requireRole('owner'), app.denyDemo] };
  app.get('/settings/voice-attestation', read, async (req): Promise<VoiceAttestationState> =>
    withContext(db, ctx(req), async (tx) => {
      const a = await activeAttestation(tx);
      return {
        attested: !!a,
        attestedAt: a ? a.at.toISOString() : null,
        statementVersion: a?.version ?? null,
        statement: VOICE_ATTESTATION_STATEMENTS.v1,
      };
    }),
  );

  // Owner only: a legal statement on behalf of the merchant. Insert-only + audited.
  app.post('/settings/voice-attestation', owner, async (req, reply) => {
    const body = parse(VoiceAttestationBody, req.body);
    const action = body.accept ? 'attested' : 'withdrawn';
    await withContext(db, ctx(req), async (tx) => {
      await tx
        .insertInto('consent_attestations')
        .values({
          tenant_id: req.auth!.tenantId!,
          kind: 'voice_calls_incl_ai',
          action,
          statement_version: body.statementVersion,
          statement: VOICE_ATTESTATION_STATEMENTS[body.statementVersion],
          actor_user_id: req.auth!.userId,
          ip: req.ip ?? null,
          user_agent: req.headers['user-agent']?.slice(0, 512) ?? null,
        })
        .execute();
      await audit(tx, {
        tenantId: req.auth!.tenantId,
        actorUserId: req.auth!.userId,
        action: `consent.attestation.${action}`,
        target: 'voice_calls_incl_ai',
        meta: { statement_version: body.statementVersion },
        ...meta(req),
      });
    });
    return reply.code(201).send({ status: action });
  });

  /* -------------------------------- journeys ------------------------------- */
  app.get('/journeys', read, async (req): Promise<JourneysResponse> => {
    const q = parse(JourneysQuery, req.query);
    return withContext(db, ctx(req), async (tx) => {
      const page = await listJourneyIds(tx, q, clock());
      const ids = page.rows.map((r) => r.id);
      const byId = new Map((await summaries(tx, { ids, limit: q.limit })).map((j) => [j.id, j]));
      return {
        items: ids.map((id) => byId.get(id)!),
        nextCursor: page.nextCursor,
        prevCursor: page.prevCursor,
        total: page.total,
        counts: page.counts,
      };
    });
  });

  // Live timeline as Server-Sent Events. Read with fetch() (EventSource can't send the bearer token).
  app.get('/journeys/stream', read, async (req, reply) => {
    const q = parse(
      z
        .object({
          after: z.coerce.number().int().min(0).optional(),
          once: z.enum(['1']).optional(),
        })
        .strict(),
      req.query,
    );
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    // No cursor = start at "now": a fresh viewer gets new events, not the whole history.
    let cursor =
      q.after ??
      Number(
        (
          await withContext(db, ctx(req), (tx) =>
            tx
              .selectFrom('journey_events')
              .select((eb) => eb.fn.max('id').as('m'))
              .executeTakeFirst(),
          )
        )?.m ?? 0,
      );
    let open = true;
    req.raw.on('close', () => {
      open = false;
    });
    const flush = async () => {
      const rows = await withContext(db, ctx(req), (tx) =>
        tx
          .selectFrom('journey_events')
          .select(['id', 'journey_id', 'type', 'detail', 'created_at'])
          .where('id', '>', String(cursor))
          .orderBy('id')
          .limit(200)
          .execute(),
      );
      for (const r of rows) {
        cursor = Number(r.id);
        const data = {
          id: cursor,
          journeyId: r.journey_id,
          type: r.type,
          detail: r.detail,
          createdAt: iso(r.created_at),
        };
        reply.raw.write(`event: journey\nid: ${cursor}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };
    await flush();
    if (q.once) return reply.raw.end();
    let beats = 0;
    while (open) {
      await new Promise((r) => setTimeout(r, 1000));
      if (!open) break;
      await flush().catch(() => undefined);
      if (++beats % 15 === 0) reply.raw.write(': keep-alive\n\n');
    }
    reply.raw.end();
  });

  app.get<{ Params: { id: string } }>(
    '/journeys/:id',
    read,
    async (req): Promise<JourneyDetailResponse> => {
      const id = parse(z.string().uuid(), req.params.id);
      return withContext(db, ctx(req), async (tx) => {
        const [journey] = await summaries(tx, { id, limit: 1 });
        if (!journey) throw new AppError('NOT_FOUND', 'Journey not found');
        const events = await tx
          .selectFrom('journey_events')
          .select(['id', 'journey_id', 'type', 'detail', 'created_at'])
          .where('journey_id', '=', id)
          // chronological (seeded history is written per channel, not in time order)
          .orderBy('created_at')
          .orderBy('id')
          .execute();
        const { rows: msgs } = await sql<{
          id: string;
          direction: 'out' | 'in';
          step: string | null;
          body: string;
          status: string;
          at: Date;
        }>`
          SELECT id::text, 'out' AS direction, step, body, status, created_at AS at
            FROM outbound_messages WHERE journey_id = ${id}
          UNION ALL
          SELECT id::text, 'in', intent, body, 'received', received_at
            FROM inbound_messages WHERE journey_id = ${id}
          ORDER BY at, id`.execute(tx);
        const phone = await tx
          .selectFrom('recovery_journeys as j')
          .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
          .select('c.phone_e164')
          .where('j.id', '=', id)
          .executeTakeFirst();
        const consent = phone?.phone_e164
          ? await effectiveConsentState(tx, phone.phone_e164, deps.env.PII_PEPPER)
          : null;
        return {
          journey,
          // the shopper's phone stays server-side: states only
          consent: { sms: consent?.sms ?? 'unknown', voice: consent?.voice ?? 'unknown' },
          messages: msgs.map((m) => ({ ...m, at: iso(m.at)! })),
          events: collapseEvents(
            events.map((e) => ({
              id: Number(e.id),
              journeyId: e.journey_id,
              type: e.type,
              detail: e.detail as Record<string, unknown>,
              createdAt: iso(e.created_at)!,
            })),
          ),
          nextWindowOpensAt: iso(await windowOpensAt(tx, id, clock())),
        };
      });
    },
  );

  /* -------------------------------- consent -------------------------------- */
  app.get('/consent', read, async (req) => {
    const { phone } = parse(z.object({ phone: E164 }).strict(), req.query);
    return withContext(db, ctx(req), (tx) => effectiveConsentState(tx, phone, deps.env.PII_PEPPER));
  });

  app.post('/consent', manage, async (req, reply) => {
    const body = parse(ManualConsentBody, req.body);
    await withContext(db, ctx(req), async (tx) => {
      await recordConsent(tx, req.auth!.tenantId!, {
        phone: body.phone,
        channel: body.channel,
        action: body.action,
        source: 'manual',
        occurredAt: clock(),
        evidence: { note: body.note, recorded_by: req.auth!.userId },
      });
      await audit(tx, {
        tenantId: req.auth!.tenantId,
        actorUserId: req.auth!.userId,
        action: 'consent.manual',
        target: `consent:${body.channel}`,
        meta: { action: body.action },
        ...meta(req),
      });
    });
    return reply.code(201).send({ status: 'recorded' });
  });

  /* ------------------------------- simulator ------------------------------- */
  app.post('/simulator/inbound', manage, async (req, reply) => {
    const body = parse(SimulateInboundBody, req.body);
    const from = await withContext(db, ctx(req), async (tx) => {
      await simulatedOnly(tx, req.auth!.tenantId!);
      if ('phone' in body) return body.phone;
      const j = await tx
        .selectFrom('recovery_journeys as j')
        .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
        .select('c.phone_e164')
        .where('j.id', '=', body.journeyId)
        .executeTakeFirst();
      if (!j?.phone_e164) throw new AppError('NOT_FOUND', 'That cart has no phone number');
      return j.phone_e164;
    });
    const replyText = await handleInbound(
      db,
      queue,
      deps,
      {
        tenantIds: [req.auth!.tenantId!],
        provider: 'simulated',
        providerMessageId: `SIMIN${randomUUID().replace(/-/g, '')}`,
        from,
        body: body.body,
      },
      clock(),
    );
    return reply.code(202).send({ reply: replyText });
  });

  app.post<{ Params: { id: string } }>(
    '/simulator/journeys/:id/fast-forward',
    manage,
    async (req, reply) => {
      const id = parse(z.string().uuid(), req.params.id);
      const now = clock();
      // Quiet hours: nothing runs. Each attempt is audited; the timeline gets one
      // "blocked" row per attempt, which the detail view collapses into a count.
      const opensAt = await withContext(db, ctx(req), async (tx) => {
        await simulatedOnly(tx, req.auth!.tenantId!);
        const at = await windowOpensAt(tx, id, now);
        if (!at) return null;
        await audit(tx, {
          tenantId: req.auth!.tenantId!,
          actorUserId: req.auth!.userId,
          action: 'simulator.fast_forward_blocked',
          target: id,
          ip: req.ip,
          meta: { reason: 'quiet_hours', opensAt: at.toISOString() },
        });
        await journeyEvent(tx, req.auth!.tenantId!, id, 'fast_forward_blocked', {
          opensAt: at.toISOString(),
        });
        return at;
      });
      if (opensAt)
        throw new AppError('CONFLICT', "It's outside 9 AM–9 PM their time. Next step opens then.", {
          opensAt: opensAt.toISOString(),
        });
      // If the journey is waiting on an AI call, "fast-forward" dials it now.
      // Simulated mode only; skips ONLY the 30 min contact gap: consent, quiet
      // hours and journey state are still enforced by the dialer.
      const pendingCall = await withContext(db, ctx(req), async (tx) => {
        await simulatedOnly(tx, req.auth!.tenantId!);
        const t = await tx
          .selectFrom('call_tasks')
          .select('id')
          .where('journey_id', '=', id)
          .where('target', '=', 'ai')
          .where('status', '=', 'pending')
          .executeTakeFirst();
        if (t) {
          await tx
            .updateTable('call_tasks')
            .set({ not_before: now, updated_at: now })
            .where('id', '=', t.id)
            .execute();
          await journeyEvent(tx, req.auth!.tenantId!, id, 'fast_forwarded', { to: 'ai_call' });
        }
        return t;
      });
      if (pendingCall) {
        const dialed = await placeAiCall(
          db,
          queue,
          deps,
          { tenantId: req.auth!.tenantId!, taskId: pendingCall.id },
          now,
          {
            ignoreContactGap: true,
          },
        );
        return reply.code(202).send({ status: dialed ? 'dialing' : 'not_dialed' });
      }
      await withContext(db, ctx(req), async (tx) => {
        const j = await tx
          .updateTable('recovery_journeys')
          .set({ next_step_at: now, updated_at: now })
          .where('id', '=', id)
          .where('status', 'in', ['scheduled', 'active', 'holdout'])
          .returning('id')
          .executeTakeFirst();
        if (!j) throw new AppError('NOT_FOUND', 'No open journey with this id');
        await journeyEvent(tx, req.auth!.tenantId!, id, 'fast_forwarded');
      });
      await queue.enqueue(
        JOURNEY_QUEUES.advance,
        { tenantId: req.auth!.tenantId!, journeyId: id },
        { singletonKey: id },
      );
      return reply.code(202).send({ status: 'scheduled' });
    },
  );

  /**
   * Demo only: run the journey's next step as if the shopper's clock were at the
   * opening of their 9:00 window. Simulated tenants only, and the send path
   * refuses any non-simulated message (sendMessage preview). Real sends and their
   * quiet-hours gates are untouched.
   */
  app.post<{ Params: { id: string } }>(
    '/simulator/journeys/:id/preview-window',
    manage,
    async (req, reply) => {
      const id = parse(z.string().uuid(), req.params.id);
      const tenantId = req.auth!.tenantId!;
      const at = await withContext(db, ctx(req), async (tx) => {
        await simulatedOnly(tx, tenantId);
        const s = await getSettings(tx, tenantId);
        if (!s.simulatedMode) throw new AppError('CONFLICT', 'Preview is demo-only');
        const opens = (await windowOpensAt(tx, id, clock())) ?? clock();
        const j = await tx
          .updateTable('recovery_journeys')
          .set({ next_step_at: opens })
          .where('id', '=', id)
          .where('status', 'in', ['scheduled', 'active'])
          .returning('id')
          .executeTakeFirst();
        if (!j) throw new AppError('NOT_FOUND', 'No open journey with this id');
        await audit(tx, {
          tenantId,
          actorUserId: req.auth!.userId,
          action: 'simulator.preview_window',
          target: id,
          ip: req.ip,
          meta: { at: opens.toISOString() },
        });
        await journeyEvent(tx, tenantId, id, 'previewed_at_window', { at: opens.toISOString() });
        return opens;
      });
      const ids = await advanceJourney(db, queue, deps, { tenantId, journeyId: id }, at, {
        inline: true,
      });
      for (const messageId of ids)
        await sendMessage(db, deps, { tenantId, messageId }, at, { preview: true });
      return reply.code(202).send({ status: 'previewed', at: at.toISOString() });
    },
  );
}
