import { linkBaseFrom } from '../../lib/links.js';
import { useSimulated } from '../journeys/settings.js';
import { sql } from 'kysely';
import { withContext, type Db, type Tx } from '../../db/client.js';
import type { Queue } from '../../queue/queue.js';
import { canContact, recordConsent } from '../compliance/consent.js';
import {
  candidateZones,
  isAllowedAt,
  nextAllowedAt,
  windowEnd,
} from '../compliance/quiet-hours.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { issueDiscountCode, JOURNEY_QUEUES, MIN_GAP_MS } from '../journeys/engine.js';
import { journeyEvent } from '../journeys/events.js';
import { getSettings } from '../journeys/settings.js';
import { sms2 } from '../messaging/templates.js';
import { decideTurn, openingLine, type Decision, type Turn } from './agent.js';
import { maskCardNumbers } from './guardrails.js';
import { walletState } from '../billing/ledger.js';
import { trackedLink } from '../billing/links.js';
import { WALLET_RECHECK_MS } from '../journeys/engine.js';

/*
 * One conversation core for every transport: Twilio webhooks and the simulator
 * both call placeAiCall -> onAnswered -> onSpeech* -> onCallStatus (ADR-0024).
 * Every function takes `now` (deterministic tests). Provider and model calls
 * happen OUTSIDE database transactions.
 */

export interface VoiceResponse {
  say: string | null;
  gather: boolean;
  hangup: boolean;
}
const HANGUP: VoiceResponse = { say: null, gather: false, hangup: true };

type CallRow = {
  id: string;
  status: string;
  journey_id: string;
  call_task_id: string;
  to_e164: string;
  provider: string;
  turns: number;
};

async function journeyContext(tx: Tx, journeyId: string) {
  return tx
    .selectFrom('recovery_journeys as j')
    .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
    .innerJoin('tenants as t', 't.id', 'j.tenant_id')
    .select([
      'j.id',
      'j.status',
      'j.expires_at',
      'j.tenant_id',
      'c.source',
      'c.phone_e164',
      'c.country_code',
      'c.province_code',
      'c.total_minor',
      'c.currency',
      'c.recovery_url',
      't.name as store',
    ])
    .select(sql<{ title: string; quantity: number }[]>`c.line_items`.as('line_items'))
    .where('j.id', '=', journeyId)
    .executeTakeFirst();
}

const zonesFor = (j: {
  phone_e164: string | null;
  country_code: string | null;
  province_code: string | null;
}) =>
  candidateZones({
    phoneE164: j.phone_e164,
    countryCode: j.country_code,
    province: j.province_code,
  });

/* --------------------------------- dialer -------------------------------- */

/**
 * Places the AI call for a due task AT MOST ONCE. Re-checks: journey still
 * active, effective voice consent, quiet hours (reschedules into the next window
 * if the journey is still open, else cancels).
 */
export async function placeAiCall(
  db: Db,
  _queue: Queue,
  deps: JourneyDeps,
  job: { tenantId: string; taskId: string },
  now: Date = new Date(),
  opts: { ignoreContactGap?: boolean } = {},
): Promise<boolean> {
  const ctx = { tenantId: job.tenantId, userId: null };
  const claimed = await withContext(db, ctx, async (tx) => {
    const task = await tx
      .selectFrom('call_tasks')
      .select(['id', 'journey_id', 'to_e164', 'status', 'target'])
      .where('id', '=', job.taskId)
      .forUpdate()
      .executeTakeFirst();
    if (!task || task.status !== 'pending' || task.target !== 'ai') return null;
    const end = async (outcome: string) => {
      await tx
        .updateTable('call_tasks')
        .set({ status: 'cancelled', outcome, completed_at: now, updated_at: now })
        .where('id', '=', task.id)
        .execute();
      await journeyEvent(tx, job.tenantId, task.journey_id, 'call_cancelled', { reason: outcome });
      return null;
    };
    const j = await journeyContext(tx, task.journey_id);
    if (!j || j.status !== 'active') return end('journey_ended');
    if (!(await canContact(tx, task.to_e164, 'voice', deps.env.PII_PEPPER)))
      return end('no_voice_consent');
    const zones = zonesFor(j);
    if (!isAllowedAt(now, zones)) {
      const next = nextAllowedAt(now, zones);
      if (!next || next >= new Date(j.expires_at)) return end('window_closed');
      await tx
        .updateTable('call_tasks')
        .set({ not_before: next, not_after: windowEnd(next, zones) ?? next, updated_at: now })
        .where('id', '=', task.id)
        .execute();
      await journeyEvent(tx, job.tenantId, task.journey_id, 'call_deferred_quiet_hours', {
        until: next.toISOString(),
      });
      return null;
    }
    // Prepaid: no NEW contact while the wallet is empty (re-checked later).
    if ((await walletState(tx, job.tenantId)).paused) {
      const at = new Date(now.getTime() + WALLET_RECHECK_MS);
      if (at >= new Date(j.expires_at)) return end('window_closed');
      await tx
        .updateTable('call_tasks')
        .set({ not_before: at, updated_at: now })
        .where('id', '=', task.id)
        .execute();
      await journeyEvent(tx, job.tenantId, task.journey_id, 'call_paused_wallet_empty', {});
      return null;
    }
    // Never stack contacts: keep the engine's 30 min gap after any SMS of this journey.
    const recent = opts.ignoreContactGap
      ? undefined
      : await tx
          .selectFrom('outbound_messages')
          .select('id')
          .where('journey_id', '=', task.journey_id)
          .where('status', 'in', ['queued', 'sending', 'sent', 'delivered'])
          .where('created_at', '>', new Date(now.getTime() - MIN_GAP_MS))
          .where('created_at', '<=', now)
          .executeTakeFirst();
    if (recent) {
      const at = new Date(now.getTime() + MIN_GAP_MS);
      if (at >= new Date(j.expires_at)) return end('window_closed');
      await tx
        .updateTable('call_tasks')
        .set({ not_before: at, updated_at: now })
        .where('id', '=', task.id)
        .execute();
      await journeyEvent(tx, job.tenantId, task.journey_id, 'call_deferred_gap', {
        until: at.toISOString(),
      });
      return null;
    }
    const settings = await getSettings(tx, job.tenantId);
    const simulated = await useSimulated(tx, job.tenantId, settings, deps.env, deps.voice.twilio);
    await tx
      .updateTable('call_tasks')
      .set((eb) => ({ status: 'in_progress', attempts: eb('attempts', '+', 1), updated_at: now }))
      .where('id', '=', task.id)
      .execute();
    const call = await tx
      .insertInto('calls')
      .values({
        tenant_id: job.tenantId,
        call_task_id: task.id,
        journey_id: task.journey_id,
        mode: 'ai',
        provider: simulated ? 'simulated' : 'twilio',
        to_e164: task.to_e164,
      })
      .returning(['id', 'provider'])
      .executeTakeFirstOrThrow();
    await journeyEvent(tx, job.tenantId, task.journey_id, 'call_dialing', {
      call_id: call.id,
      provider: call.provider,
    });
    return {
      callId: call.id,
      provider: call.provider,
      to: task.to_e164,
      taskId: task.id,
      journeyId: task.journey_id,
    };
  });
  if (!claimed) return false;

  const provider = claimed.provider === 'twilio' ? deps.voice.twilio : deps.voice.simulated;
  const base = `${deps.env.WEBHOOK_BASE_URL}/webhooks/twilio/voice`;
  try {
    if (!provider) throw new Error('twilio_not_configured');
    const r = await provider.placeCall({
      to: claimed.to,
      answerUrl: `${base}/answer?callId=${claimed.callId}`,
      statusUrl: `${base}/status?callId=${claimed.callId}`,
      machineDetection: true,
    });
    await withContext(db, ctx, (tx) =>
      tx
        .updateTable('calls')
        .set({ provider_call_sid: r.callSid, status: 'ringing', updated_at: new Date() })
        .where('id', '=', claimed.callId)
        .execute(),
    );
  } catch {
    await withContext(db, ctx, async (tx) => {
      await tx
        .updateTable('calls')
        .set({ status: 'failed', outcome: 'error', ended_at: new Date() })
        .where('id', '=', claimed.callId)
        .execute();
      await tx
        .updateTable('call_tasks')
        .set({ status: 'done', outcome: 'error', completed_at: new Date() })
        .where('id', '=', claimed.taskId)
        .execute();
      await journeyEvent(tx, job.tenantId, claimed.journeyId, 'call_failed', {
        call_id: claimed.callId,
      });
    });
  }
  return true;
}

/* ------------------------------- conversation ----------------------------- */

async function addTurn(
  tx: Tx,
  tenantId: string,
  callId: string,
  speaker: Turn['speaker'],
  text: string,
  now: Date,
) {
  const { rows } = await sql<{
    n: number;
  }>`SELECT COALESCE(MAX(seq), 0)::int AS n FROM call_turns WHERE call_id = ${callId}`.execute(tx);
  await tx
    .insertInto('call_turns')
    .values({
      tenant_id: tenantId,
      call_id: callId,
      seq: (rows[0]?.n ?? 0) + 1,
      speaker,
      text,
      created_at: now,
      expires_at: new Date(now.getTime() + 30 * 86_400_000),
    })
    .execute();
}

async function lockCall(tx: Tx, callId: string): Promise<CallRow | undefined> {
  return tx
    .selectFrom('calls')
    .select(['id', 'status', 'journey_id', 'call_task_id', 'to_e164', 'provider', 'turns'])
    .where('id', '=', callId)
    .forUpdate()
    .executeTakeFirst();
}

async function tenantOf(db: Db, callId: string): Promise<string | null> {
  const { rows } = await sql<{
    tenant_id: string;
  }>`SELECT * FROM call_tenant(${callId}::uuid)`.execute(db);
  return rows[0]?.tenant_id ?? null;
}

async function finishTask(tx: Tx, taskId: string, outcome: string, now: Date) {
  await tx
    .updateTable('call_tasks')
    .set({ status: 'done', outcome, completed_at: now, updated_at: now })
    .where('id', '=', taskId)
    .where('status', 'in', ['pending', 'in_progress'])
    .execute();
}

/** Callee picked up (or a machine did). Machine -> hang up silently, never leave a voicemail. */
export async function onAnswered(
  db: Db,
  deps: JourneyDeps,
  input: { callId: string; answeredBy: 'human' | 'machine' | 'unknown' },
  now: Date = new Date(),
): Promise<VoiceResponse> {
  const tenantId = await tenantOf(db, input.callId);
  if (!tenantId) return HANGUP;
  return withContext(db, { tenantId, userId: null }, async (tx) => {
    const call = await lockCall(tx, input.callId);
    if (!call || !['dialing', 'ringing'].includes(call.status)) return HANGUP;
    if (input.answeredBy === 'machine') {
      await tx
        .updateTable('calls')
        .set({
          status: 'voicemail',
          answered_by: 'machine',
          outcome: 'voicemail_hangup',
          ended_at: now,
          updated_at: now,
        })
        .where('id', '=', call.id)
        .execute();
      await finishTask(tx, call.call_task_id, 'voicemail', now);
      await journeyEvent(tx, tenantId, call.journey_id, 'call_voicemail_hangup', {
        call_id: call.id,
      });
      return HANGUP;
    }
    // Last-second gates: the journey may have ended or consent changed while ringing.
    const j = await journeyContext(tx, call.journey_id);
    const ok =
      j &&
      j.status === 'active' &&
      (await canContact(tx, call.to_e164, 'voice', deps.env.PII_PEPPER)) &&
      isAllowedAt(now, zonesFor(j));
    if (!ok) {
      await tx
        .updateTable('calls')
        .set({ status: 'cancelled', ended_at: now, updated_at: now })
        .where('id', '=', call.id)
        .execute();
      await finishTask(tx, call.call_task_id, 'gate_failed_on_answer', now);
      return HANGUP;
    }
    const opening = openingLine(j.store);
    await tx
      .updateTable('calls')
      .set({
        status: 'in_progress',
        answered_by: input.answeredBy === 'human' ? 'human' : 'unknown',
        answered_at: now,
        updated_at: now,
      })
      .where('id', '=', call.id)
      .execute();
    await addTurn(tx, tenantId, call.id, 'agent', opening, now);
    await journeyEvent(tx, tenantId, call.journey_id, 'call_answered', { call_id: call.id });
    return { say: opening, gather: true, hangup: false };
  });
}

const OUTCOME: Record<Decision['action'], string | null> = {
  continue: null,
  send_link: 'link_sent',
  send_discount: 'discount_sent',
  handoff_human: 'handoff',
  opt_out: 'opted_out',
  end: null,
};

/** One customer utterance -> one agent reply (+ side effects). */
export async function onSpeech(
  db: Db,
  queue: Queue,
  deps: JourneyDeps,
  input: { callId: string; text: string },
  now: Date = new Date(),
): Promise<VoiceResponse> {
  const tenantId = await tenantOf(db, input.callId);
  if (!tenantId) return HANGUP;
  const ctx = { tenantId, userId: null };
  const text = (input.text ?? '').trim();

  // Phase 1 (tx): record the customer turn, build the agent context.
  const prep = await withContext(db, ctx, async (tx) => {
    const call = await lockCall(tx, input.callId);
    if (!call || call.status !== 'in_progress') return null;
    const j = await journeyContext(tx, call.journey_id);
    if (!j) return null;
    const history = (await tx
      .selectFrom('call_turns')
      .select(['speaker', 'text'])
      .where('call_id', '=', call.id)
      .orderBy('seq')
      .execute()) as Turn[];
    if (!text) {
      // the previous turn pair was (system: silence, agent: re-prompt)
      const silentAlready = history.at(-2)?.speaker === 'system';
      await addTurn(tx, tenantId, call.id, 'system', '(no speech detected)', now);
      if (silentAlready) {
        const bye = "Sorry, I can't hear you. Goodbye!";
        await addTurn(tx, tenantId, call.id, 'agent', bye, now);
        await tx
          .updateTable('calls')
          .set({ outcome: 'no_decision', updated_at: now })
          .where('id', '=', call.id)
          .execute();
        await finishTask(tx, call.call_task_id, 'no_decision', now);
        return { done: { say: bye, gather: false, hangup: true } as VoiceResponse };
      }
      const again = "Sorry, I didn't catch that. Could you say that again?";
      await addTurn(tx, tenantId, call.id, 'agent', again, now);
      return { done: { say: again, gather: true, hangup: false } as VoiceResponse };
    }
    await addTurn(tx, tenantId, call.id, 'customer', maskCardNumbers(text), now);
    const settings = await getSettings(tx, tenantId);
    const total = j.total_minor === null ? null : Number(j.total_minor);
    return {
      call,
      j,
      settings,
      history,
      agent: {
        storeName: j.store,
        items: (j.line_items ?? []).map((i) => ({
          title: String(i.title),
          quantity: Number(i.quantity ?? 1),
        })),
        totalFormatted:
          total !== null && j.currency
            ? new Intl.NumberFormat('en', { style: 'currency', currency: j.currency }).format(
                total / 100,
              )
            : 'unknown',
        discountPercent: settings.discountPercent,
        canText: await canContact(tx, call.to_e164, 'sms', deps.env.PII_PEPPER),
        turn: call.turns + 1,
        maxTurns: deps.env.VOICE_MAX_TURNS,
      },
    };
  });
  if (!prep) return HANGUP;
  if ('done' in prep && prep.done) return prep.done;
  if (!('call' in prep) || !prep.call) return HANGUP;

  // Phase 2 (no tx): the model.
  const decision = await decideTurn(deps.llm, prep.agent, prep.history, text);

  // Phase 3 (tx): apply the decision.
  const { response, sendIds } = await withContext(db, ctx, async (tx) => {
    const call = prep.call;
    const sendIds: string[] = [];
    await addTurn(tx, tenantId, call.id, 'agent', decision.reply, now);
    const final = decision.action !== 'continue';
    let outcome = OUTCOME[decision.action] ?? decision.outcome ?? (final ? 'no_decision' : null);
    if (final && !OUTCOME[decision.action] && decision.outcome) outcome = decision.outcome;

    const queueSms = async (step: string, body: string) => {
      const m = await tx
        .insertInto('outbound_messages')
        .values({
          tenant_id: tenantId,
          journey_id: call.journey_id,
          step,
          to_e164: call.to_e164,
          body,
          created_at: now,
          updated_at: now,
          provider: (await useSimulated(tx, tenantId, prep.settings, deps.env, deps.twilio))
            ? 'simulated'
            : 'twilio',
        })
        .onConflict((oc) => oc.constraint('outbound_messages_step_uniq').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (m) sendIds.push(m.id);
    };

    const tracked = async (step: string) =>
      prep.j.recovery_url
        ? trackedLink(tx, {
            tenantId,
            journeyId: call.journey_id,
            step,
            targetUrl: prep.j.recovery_url,
            baseUrl: linkBaseFrom(deps.env),
          })
        : null;

    switch (decision.action) {
      case 'send_link': {
        const url = await tracked('call_link');
        const link = url ? ` ${url}` : ' on our website';
        await queueSms(
          'call_link',
          `${prep.j.store}: Here is your secure link to complete your order:${link} Reply STOP to opt out.`,
        );
        break;
      }
      case 'send_discount': {
        const d = await issueDiscountCode(tx, {
          tenantId,
          journeyId: call.journey_id,
          percent: prep.settings.discountPercent,
          expiresAt: new Date(prep.j.expires_at),
          checkoutSource: prep.j.source,
        });
        await queueSms(
          'call_discount',
          sms2(
            prep.j.store,
            prep.settings.discountPercent,
            d.code,
            new Date(prep.j.expires_at),
            await tracked('call_discount'),
          ),
        );
        break;
      }
      case 'handoff_human': {
        const zones = zonesFor(prep.j);
        const notBefore = nextAllowedAt(now, zones) ?? now;
        await tx
          .insertInto('call_tasks')
          .values({
            tenant_id: tenantId,
            journey_id: call.journey_id,
            target: 'human',
            reason: 'ai_handoff',
            to_e164: call.to_e164,
            not_before: notBefore,
            not_after: windowEnd(notBefore, zones) ?? notBefore,
          })
          .onConflict((oc) => oc.constraint('call_tasks_journey_target_uniq').doNothing())
          .execute();
        await tx
          .updateTable('recovery_journeys')
          .set({ human_requested: true, updated_at: now })
          .where('id', '=', call.journey_id)
          .execute();
        break;
      }
      case 'opt_out':
        await recordConsent(tx, tenantId, {
          phone: call.to_e164,
          channel: 'voice',
          action: 'revoked',
          source: 'voice_request',
          occurredAt: now,
          evidence: { call_id: call.id },
        });
        break;
    }

    await tx
      .updateTable('calls')
      .set((eb) => ({
        turns: eb('turns', '+', 1),
        ...(outcome ? { outcome: outcome as never } : {}),
        updated_at: now,
      }))
      .where('id', '=', call.id)
      .execute();
    if (final) {
      await finishTask(tx, call.call_task_id, outcome ?? 'no_decision', now);
      await journeyEvent(tx, tenantId, call.journey_id, 'call_outcome', {
        call_id: call.id,
        action: decision.action,
        outcome,
        source: decision.source,
      });
    }
    return {
      response: { say: decision.reply, gather: !final, hangup: final } as VoiceResponse,
      sendIds,
    };
  });
  for (const messageId of sendIds) {
    await queue.enqueue(JOURNEY_QUEUES.send, { tenantId, messageId }, { singletonKey: messageId });
  }
  return response;
}

const FROM_TWILIO: Record<string, string> = {
  completed: 'completed',
  'no-answer': 'no_answer',
  busy: 'busy',
  failed: 'failed',
  canceled: 'cancelled',
};

/** Terminal status from the provider (or simulator hang-up). Idempotent. */
export async function onCallStatus(
  db: Db,
  input: { callId: string; status: string },
  now: Date = new Date(),
) {
  const status = FROM_TWILIO[input.status];
  if (!status) return;
  const tenantId = await tenantOf(db, input.callId);
  if (!tenantId) return;
  await withContext(db, { tenantId, userId: null }, async (tx) => {
    const call = await lockCall(tx, input.callId);
    if (
      !call ||
      ['completed', 'no_answer', 'busy', 'failed', 'voicemail', 'cancelled'].includes(call.status)
    )
      return;
    await tx
      .updateTable('calls')
      .set({ status: status as never, ended_at: now, updated_at: now })
      .where('id', '=', call.id)
      .execute();
    await finishTask(tx, call.call_task_id, status === 'completed' ? 'completed' : status, now);
    await journeyEvent(tx, tenantId, call.journey_id, 'call_ended', { call_id: call.id, status });
  });
}

/** A call with no status update for this long has lost its Twilio callback. */
export const STALE_CALL_MS = 30 * 60_000;

/**
 * Closes AI calls whose status callback never arrived, so neither the call nor its
 * task stays open forever. Runs on the per-minute tick. In-progress calls end as
 * "no decision"; calls that never connected as "error".
 */
export async function sweepStaleCalls(db: Db, now: Date = new Date(), limit = 200) {
  const { rows } = await sql<{
    id: string;
    tenant_id: string;
  }>`SELECT * FROM stale_ai_calls(${new Date(now.getTime() - STALE_CALL_MS)}, ${limit})`.execute(
    db,
  );
  let closed = 0;
  for (const r of rows) {
    await withContext(db, { tenantId: r.tenant_id, userId: null }, async (tx) => {
      const call = await lockCall(tx, r.id);
      if (!call || !['dialing', 'ringing', 'in_progress'].includes(call.status)) return;
      const talked = call.status === 'in_progress';
      await tx
        .updateTable('calls')
        .set({
          status: talked ? 'completed' : 'failed',
          outcome: sql<string>`COALESCE(outcome, ${talked ? 'no_decision' : 'error'})` as never,
          ended_at: now,
          updated_at: now,
        })
        .where('id', '=', call.id)
        .execute();
      await finishTask(tx, call.call_task_id, talked ? 'completed' : 'failed', now);
      await journeyEvent(tx, r.tenant_id, call.journey_id, 'call_timed_out', {
        call_id: call.id,
        status: call.status,
      });
      closed += 1;
    });
  }
  return closed;
}

/** 30-day transcript retention (user decision). */
export async function purgeTranscripts(db: Db, now: Date = new Date()): Promise<number> {
  const { rows } = await sql<{ n: number }>`SELECT purge_expired_call_turns(${now}) AS n`.execute(
    db,
  );
  return rows[0]?.n ?? 0;
}
