import { linkBaseFrom } from '../../lib/links.js';
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { withContext, type Db, type Tx } from '../../db/client.js';
import type { JourneyStep } from '../../db/types.js';
import type { Queue } from '../../queue/queue.js';
import { canContact } from '../compliance/consent.js';
import { candidateZones, nextAllowedAt, windowEnd } from '../compliance/quiet-hours.js';
import { sms1, sms2 } from '../messaging/templates.js';
import type { JourneyDeps } from './deps.js';
import { journeyEvent } from './events.js';
import { holdoutBucket } from './holdout.js';
import { getSettings, useSimulated } from './settings.js';
import { openCredit, tickBilling } from '../billing/credits.js';
import { walletState } from '../billing/ledger.js';
import { trackedLink } from '../billing/links.js';

export const JOURNEY_QUEUES = {
  tick: 'journey.tick',
  advance: 'journey.advance',
  send: 'message.send',
  placeCall: 'call.place',
  purgeTranscripts: 'voice.purge_transcripts',
} as const;

const MIN = 60_000;
/** Minimum gap between two contacts when a step was delayed (e.g. by quiet hours). */
export const MIN_GAP_MS = 30 * MIN;

/* --------------------------------------------------------------------------
 * Lifecycle hooks called from ingestion (same transaction as the upsert).
 * ------------------------------------------------------------------------ */

/** Creates the journey for an open/abandoned/declined checkout. Idempotent (one per checkout). */
export async function ensureJourney(
  tx: Tx,
  tenantId: string,
  checkoutId: string,
  now: Date,
): Promise<void> {
  const c = await tx
    .selectFrom('checkouts as c')
    .leftJoin('customers as cu', 'cu.id', 'c.customer_id')
    .select([
      'c.id',
      'c.status',
      'c.source',
      'c.phone_e164',
      'c.email',
      'c.source_created_at',
      'c.created_at',
      'cu.external_id as customer_ext',
    ])
    .where('c.id', '=', checkoutId)
    .executeTakeFirst();
  if (!c || c.status === 'completed') return;
  if (
    await tx
      .selectFrom('recovery_journeys')
      .select('id')
      .where('checkout_id', '=', c.id)
      .executeTakeFirst()
  )
    return;

  // One active journey per phone: a second cart inside an open journey's window is
  // merged into it (no second set of messages/calls to the same person).
  if (c.phone_e164) {
    const open = await tx
      .selectFrom('recovery_journeys as j')
      .innerJoin('checkouts as oc', 'oc.id', 'j.checkout_id')
      .select('j.id')
      .where('oc.phone_e164', '=', c.phone_e164)
      .where('j.status', 'in', ['scheduled', 'active'])
      .where('j.checkout_id', '!=', c.id)
      .executeTakeFirst();
    if (open) {
      await journeyEvent(tx, tenantId, open.id, 'checkout_merged', { checkout_id: c.id });
      return;
    }
  }

  const s = await getSettings(tx, tenantId);
  const t0 = new Date(c.source_created_at ?? c.created_at);
  const expires = new Date(t0.getTime() + s.journeyTtlMin * MIN);
  if (expires <= now) return; // replay of an old checkout: outside any attribution window

  // Holdout is per (tenant, customer): the platform's customer identity, else contact, else checkout.
  const customerKey = c.customer_ext
    ? `${c.source}:${c.customer_ext}`
    : (c.phone_e164 ?? c.email ?? `checkout:${c.id}`);
  const bucket = holdoutBucket(tenantId, customerKey);

  const inserted = await tx
    .insertInto('recovery_journeys')
    .values({
      tenant_id: tenantId,
      checkout_id: c.id,
      is_holdout: bucket < s.holdoutPercent,
      holdout_bucket: bucket,
      next_step: 'start',
      next_step_at: new Date(t0.getTime() + s.sms1DelayMin * MIN),
      started_at: t0,
      expires_at: expires,
    })
    .onConflict((oc) => oc.constraint('recovery_journeys_checkout_uniq').doNothing())
    .returning(['id', 'is_holdout'])
    .executeTakeFirst();
  if (inserted)
    await journeyEvent(tx, tenantId, inserted.id, 'created', {
      holdout: inserted.is_holdout,
      bucket,
    });
}

/** Order arrived for this checkout: recovered if we were working it, cancelled if it never started. */
export async function onCheckoutCompleted(
  tx: Tx,
  tenantId: string,
  checkoutId: string,
  orderId: string | null,
  now: Date,
) {
  const j = await tx
    .selectFrom('recovery_journeys')
    .select(['id', 'status', 'is_holdout'])
    .where('checkout_id', '=', checkoutId)
    .forUpdate()
    .executeTakeFirst();
  if (!j || !['scheduled', 'active', 'holdout'].includes(j.status)) return;
  const status = j.status === 'scheduled' ? 'cancelled' : 'recovered';
  // Billing: only journeys we actually worked (never holdout) open a credit to evaluate.
  if (status === 'recovered' && !j.is_holdout && orderId)
    await openCredit(tx, tenantId, j.id, orderId);
  await tx
    .updateTable('recovery_journeys')
    .set({
      status,
      // order kept for both outcomes: the incrementality report counts revenue intent-to-treat
      recovered_order_id: orderId,
      next_step: null,
      next_step_at: null,
      ended_at: now,
      updated_at: now,
    })
    .where('id', '=', j.id)
    .execute();
  await stopContact(tx, j.id, now);
  await journeyEvent(
    tx,
    tenantId,
    j.id,
    status,
    status === 'recovered' ? { order_id: orderId } : { reason: 'purchased_before_start' },
  );
}

export async function redeemDiscounts(
  tx: Tx,
  orderId: string,
  codes: string[],
  tenantId?: string,
  now: Date = new Date(),
) {
  if (!codes.length) return;
  const redeemed = await tx
    .updateTable('discount_codes')
    .set({ status: 'redeemed', redeemed_order_id: orderId })
    .where(
      'code',
      'in',
      codes.map((c) => c.toUpperCase()),
    )
    .where('status', '=', 'issued')
    .returning(['journey_id'])
    .execute();
  // Our code used on an order not linked to the checkout: the code proves the journey.
  for (const r of tenantId ? redeemed : []) {
    const j = await tx
      .selectFrom('recovery_journeys')
      .select(['checkout_id', 'status'])
      .where('id', '=', r.journey_id)
      .executeTakeFirst();
    if (j && j.status === 'active')
      await onCheckoutCompleted(tx, tenantId!, j.checkout_id, orderId, now);
  }
}

/** Cancel everything not yet sent/placed for a journey. */
export async function stopContact(tx: Tx, journeyId: string, now: Date) {
  await tx
    .updateTable('call_tasks')
    .set({ status: 'cancelled', updated_at: now })
    .where('journey_id', '=', journeyId)
    .where('status', '=', 'pending')
    .execute();
  await tx
    .updateTable('outbound_messages')
    .set({ status: 'cancelled', error: 'journey_ended', updated_at: now })
    .where('journey_id', '=', journeyId)
    .where('status', '=', 'queued')
    .execute();
}

/* --------------------------------------------------------------------------
 * Scheduler: a minute ticker finds due journeys; each is advanced under a lock.
 * ------------------------------------------------------------------------ */

export async function tickJourneys(
  db: Db,
  queue: Queue,
  now: Date = new Date(),
  limit = 500,
): Promise<number> {
  const { rows } = await sql<{
    id: string;
    tenant_id: string;
  }>`SELECT * FROM journeys_due(${now}, ${limit})`.execute(db);
  for (const r of rows) {
    await queue.enqueue(
      JOURNEY_QUEUES.advance,
      { tenantId: r.tenant_id, journeyId: r.id },
      { singletonKey: r.id },
    );
  }
  // Messages deferred by quiet hours (send_after) or whose send job was lost.
  const due = await sql<{
    id: string;
    tenant_id: string;
  }>`SELECT * FROM messages_due(${now}, ${limit})`.execute(db);
  for (const m of due.rows) {
    await queue.enqueue(
      JOURNEY_QUEUES.send,
      { tenantId: m.tenant_id, messageId: m.id },
      { singletonKey: m.id },
    );
  }
  // AI call tasks whose window opened: the dialer re-checks every gate.
  const calls = await sql<{
    id: string;
    tenant_id: string;
  }>`SELECT * FROM call_tasks_due(${now}, ${limit})`.execute(db);
  for (const t of calls.rows) {
    await queue.enqueue(
      JOURNEY_QUEUES.placeCall,
      { tenantId: t.tenant_id, taskId: t.id },
      { singletonKey: t.id },
    );
  }
  // Billing: evaluate pending credits, (re)try Shopify order tags.
  await tickBilling(db, queue, limit);
  return rows.length;
}

interface Ctx {
  tx: Tx;
  tenantId: string;
  now: Date;
  deps: JourneyDeps;
  journey: {
    id: string;
    status: string;
    is_holdout: boolean;
    next_step: JourneyStep | null;
    started_at: Date;
    expires_at: Date;
    human_requested: boolean;
  };
  checkout: {
    id: string;
    source: string;
    status: string;
    phone_e164: string | null;
    country_code: string | null;
    province_code: string | null;
    total_minor: string | null;
    currency: string | null;
    recovery_url: string | null;
  };
  settings: Awaited<ReturnType<typeof getSettings>>;
  storeName: string;
  toSend: string[];
}

export async function advanceJourney(
  db: Db,
  queue: Queue,
  deps: JourneyDeps,
  job: { tenantId: string; journeyId: string },
  now: Date = new Date(),
  /** inline: return the message ids instead of queueing them (demo preview sends them itself). */
  opts: { inline?: boolean } = {},
): Promise<string[]> {
  const toSend = await withContext(db, { tenantId: job.tenantId, userId: null }, async (tx) => {
    const journey = await tx
      .selectFrom('recovery_journeys')
      .select([
        'id',
        'status',
        'is_holdout',
        'next_step',
        'next_step_at',
        'started_at',
        'expires_at',
        'human_requested',
        'checkout_id',
      ])
      .where('id', '=', job.journeyId)
      .forUpdate()
      .executeTakeFirst();
    if (!journey) return [];
    const checkout = await tx
      .selectFrom('checkouts')
      .select([
        'id',
        'source',
        'status',
        'phone_e164',
        'country_code',
        'province_code',
        'total_minor',
        'currency',
        'recovery_url',
      ])
      .where('id', '=', journey.checkout_id)
      .executeTakeFirstOrThrow();
    const tenant = await tx
      .selectFrom('tenants')
      .select('name')
      .where('id', '=', job.tenantId)
      .executeTakeFirstOrThrow();
    const ctx: Ctx = {
      tx,
      tenantId: job.tenantId,
      now,
      deps,
      journey: {
        ...journey,
        started_at: new Date(journey.started_at),
        expires_at: new Date(journey.expires_at),
      },
      checkout,
      settings: await getSettings(tx, job.tenantId),
      storeName: tenant.name,
      toSend: [],
    };

    // Run every step that is due now (a step may make the next one due immediately).
    let nextAt = journey.next_step_at ? new Date(journey.next_step_at) : null;
    for (let i = 0; i < 6; i++) {
      if (
        !['scheduled', 'active', 'holdout'].includes(ctx.journey.status) ||
        !ctx.journey.next_step ||
        !nextAt ||
        nextAt > now
      )
        break;
      nextAt = await runStep(ctx, ctx.journey.next_step);
    }
    return ctx.toSend;
  });
  if (opts.inline) return toSend;
  for (const messageId of toSend) {
    await queue.enqueue(
      JOURNEY_QUEUES.send,
      { tenantId: job.tenantId, messageId },
      { singletonKey: messageId },
    );
  }
  return toSend;
}

/** When the shopper's contact window next opens, or null if it is open now (or unknown). */
export async function windowOpensAt(tx: Tx, journeyId: string, now: Date): Promise<Date | null> {
  const c = await tx
    .selectFrom('recovery_journeys as j')
    .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
    .select(['c.phone_e164', 'c.country_code', 'c.province_code'])
    .where('j.id', '=', journeyId)
    .executeTakeFirst();
  if (!c?.phone_e164) return null;
  const next = nextAllowedAt(
    now,
    candidateZones({
      phoneE164: c.phone_e164,
      countryCode: c.country_code,
      province: c.province_code,
    }),
  );
  return next && next > now ? next : null;
}

/* ------------------------------ step logic ------------------------------- */

async function setNext(
  ctx: Ctx,
  step: JourneyStep | null,
  at: Date | null,
  extra: { status?: string } = {},
): Promise<Date | null> {
  let s = step;
  let t = at;
  if (s && s !== 'expire' && t && t >= ctx.journey.expires_at) {
    s = 'expire';
    t = ctx.journey.expires_at;
  }
  await ctx.tx
    .updateTable('recovery_journeys')
    .set({
      next_step: s,
      next_step_at: t,
      updated_at: ctx.now,
      ...(extra.status ? { status: extra.status as never } : {}),
    })
    .where('id', '=', ctx.journey.id)
    .execute();
  ctx.journey.next_step = s;
  if (extra.status) ctx.journey.status = extra.status;
  return t;
}

const offset = (ctx: Ctx, minutes: number) =>
  new Date(
    Math.max(ctx.journey.started_at.getTime() + minutes * MIN, ctx.now.getTime() + MIN_GAP_MS),
  );

const event = (ctx: Ctx, type: string, detail: Record<string, unknown> = {}) =>
  journeyEvent(ctx.tx, ctx.tenantId, ctx.journey.id, type, detail);

type Gate =
  | { ok: true; zones: string[] }
  | { ok: false; reason: string }
  | { ok: 'defer'; until: Date; reason: 'quiet_hours' | 'wallet_empty' };

/** Prepaid model: no NEW contact while the wallet is at or below zero (re-checked every 15 min). */
export const WALLET_RECHECK_MS = 15 * MIN;

async function gate(ctx: Ctx, channel: 'sms' | 'voice'): Promise<Gate> {
  const phone = ctx.checkout.phone_e164;
  if (!phone) return { ok: false, reason: 'no_phone' };
  if (!(await canContact(ctx.tx, phone, channel, ctx.deps.env.PII_PEPPER)))
    return { ok: false, reason: `no_${channel}_consent` };
  const zones = candidateZones({
    phoneE164: phone,
    countryCode: ctx.checkout.country_code,
    province: ctx.checkout.province_code,
  });
  const allowed = nextAllowedAt(ctx.now, zones);
  if (!allowed) return { ok: false, reason: 'unknown_timezone' };
  if (allowed > ctx.now) return { ok: 'defer', until: allowed, reason: 'quiet_hours' };
  if ((await walletState(ctx.tx, ctx.tenantId)).paused) {
    return {
      ok: 'defer',
      until: new Date(ctx.now.getTime() + WALLET_RECHECK_MS),
      reason: 'wallet_empty',
    };
  }
  return { ok: true, zones };
}

async function deferEvent(
  ctx: Ctx,
  step: JourneyStep,
  g: { until: Date; reason: 'quiet_hours' | 'wallet_empty' },
) {
  if (g.reason === 'quiet_hours') {
    const until = g.until.toISOString();
    // one "waiting" entry per night, not one per re-run of the step
    const prev = await ctx.tx
      .selectFrom('journey_events')
      .select(['type', 'detail'])
      .where('journey_id', '=', ctx.journey.id)
      .orderBy('id', 'desc')
      .executeTakeFirst();
    const d = prev?.detail as { until?: string } | undefined;
    if (prev?.type === 'deferred_quiet_hours' && d?.until === until) return;
    return event(ctx, 'deferred_quiet_hours', { step, until });
  }
  // one "paused" entry per pause, not one per re-check
  const last = await ctx.tx
    .selectFrom('journey_events')
    .select('type')
    .where('journey_id', '=', ctx.journey.id)
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (last?.type !== 'paused_wallet_empty') await event(ctx, 'paused_wallet_empty', { step });
}

const linkBase = (ctx: Ctx) => linkBaseFrom(ctx.deps.env);
async function recoveryLink(ctx: Ctx, step: string): Promise<string | null> {
  if (!ctx.checkout.recovery_url) return null;
  return trackedLink(ctx.tx, {
    tenantId: ctx.tenantId,
    journeyId: ctx.journey.id,
    step,
    targetUrl: ctx.checkout.recovery_url,
    baseUrl: linkBase(ctx),
  });
}

/** Returns the time of the next step (or null if the journey ended). */
async function runStep(ctx: Ctx, step: JourneyStep): Promise<Date | null> {
  switch (step) {
    case 'start': {
      if (ctx.journey.is_holdout) {
        await event(ctx, 'holdout', { note: 'no contact; tracked for attribution' });
        return setNext(ctx, 'expire', ctx.journey.expires_at, { status: 'holdout' });
      }
      await event(ctx, 'started');
      return setNext(ctx, 'sms1', ctx.now, { status: 'active' });
    }

    case 'sms1':
    case 'sms2': {
      const following: [JourneyStep, Date] =
        step === 'sms1'
          ? ['voice', offset(ctx, ctx.settings.voiceDelayMin)]
          : ['expire', ctx.journey.expires_at];
      const g = await gate(ctx, 'sms');
      if (g.ok === 'defer') {
        await deferEvent(ctx, step, g);
        return setNext(ctx, step, g.until);
      }
      if (!g.ok) {
        await event(ctx, 'step_skipped', { step, reason: g.reason });
        return setNext(ctx, ...following);
      }
      let body: string;
      if (step === 'sms1') {
        body = sms1(ctx.storeName, await recoveryLink(ctx, 'sms1'));
      } else {
        const code = await issueDiscount(ctx);
        body = sms2(
          ctx.storeName,
          ctx.settings.discountPercent,
          code,
          ctx.journey.expires_at,
          await recoveryLink(ctx, 'sms2'),
        );
      }
      const simulated = await useSimulated(
        ctx.tx,
        ctx.tenantId,
        ctx.settings,
        ctx.deps.env,
        ctx.deps.twilio,
      );
      const msg = await ctx.tx
        .insertInto('outbound_messages')
        .values({
          tenant_id: ctx.tenantId,
          journey_id: ctx.journey.id,
          step,
          to_e164: ctx.checkout.phone_e164!,
          body,
          provider: simulated ? 'simulated' : 'twilio',
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.constraint('outbound_messages_step_uniq').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (msg) {
        ctx.toSend.push(msg.id);
        await event(ctx, 'sms_queued', { step, message_id: msg.id });
      }
      return setNext(ctx, ...following);
    }

    case 'voice': {
      const following = offset(ctx, ctx.settings.sms2DelayMin);
      const g = await gate(ctx, 'voice');
      if (g.ok === 'defer') {
        await deferEvent(ctx, step, g);
        return setNext(ctx, 'voice', g.until);
      }
      if (!g.ok) {
        await event(ctx, 'step_skipped', { step, reason: g.reason });
        return setNext(ctx, 'sms2', following);
      }
      const total = Number(ctx.checkout.total_minor ?? 0);
      const [target, reason] = ctx.journey.human_requested
        ? (['human', 'customer_request'] as const)
        : total >= ctx.settings.humanThresholdMinor
          ? (['human', 'cart_above_threshold'] as const)
          : (['ai', 'default'] as const);
      await ctx.tx
        .insertInto('call_tasks')
        .values({
          tenant_id: ctx.tenantId,
          journey_id: ctx.journey.id,
          target,
          reason,
          to_e164: ctx.checkout.phone_e164!,
          not_before: ctx.now,
          not_after: windowEnd(ctx.now, g.zones) ?? ctx.now,
        })
        .onConflict((oc) => oc.constraint('call_tasks_journey_target_uniq').doNothing())
        .execute();
      await event(ctx, 'call_routed', { target, reason });
      return setNext(ctx, 'sms2', following);
    }

    case 'expire': {
      await ctx.tx
        .updateTable('discount_codes')
        .set({ status: 'expired' })
        .where('journey_id', '=', ctx.journey.id)
        .where('status', '=', 'issued')
        .execute();
      await stopContact(ctx.tx, ctx.journey.id, ctx.now);
      await ctx.tx
        .updateTable('recovery_journeys')
        .set({
          status: 'expired',
          next_step: null,
          next_step_at: null,
          ended_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('id', '=', ctx.journey.id)
        .execute();
      ctx.journey.status = 'expired';
      await event(ctx, 'expired');
      return null;
    }
  }
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion

/**
 * The journey's single-use code (one per journey; SMS 2 and the call share it).
 * Shopify-sourced checkouts with an active shop get a real Shopify discount at send time.
 */
export async function issueDiscountCode(
  tx: Tx,
  j: {
    tenantId: string;
    journeyId: string;
    percent: number;
    expiresAt: Date;
    checkoutSource: string;
  },
): Promise<{ code: string; created: boolean; provider: 'shopify' | 'local' }> {
  const existing = await tx
    .selectFrom('discount_codes')
    .select(['code', 'provider'])
    .where('journey_id', '=', j.journeyId)
    .executeTakeFirst();
  if (existing) return { code: existing.code, created: false, provider: existing.provider };
  const shopActive =
    j.checkoutSource === 'shopify' &&
    !!(await tx
      .selectFrom('shopify_shops')
      .select('id')
      .where('uninstalled_at', 'is', null)
      .where('access_token_enc', 'is not', null) // a shop we can actually call
      .executeTakeFirst());
  const provider = shopActive ? ('shopify' as const) : ('local' as const);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `BACK${j.percent}-${Array.from(randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('')}`;
    const row = await tx
      .insertInto('discount_codes')
      .values({
        tenant_id: j.tenantId,
        journey_id: j.journeyId,
        code,
        percent: j.percent,
        provider,
        expires_at: j.expiresAt,
      })
      .onConflict((oc) => oc.constraint('discount_codes_code_uniq').doNothing())
      .returning('code')
      .executeTakeFirst();
    if (row) {
      await journeyEvent(tx, j.tenantId, j.journeyId, 'discount_issued', {
        percent: j.percent,
        code: row.code,
        provider,
      });
      return { code: row.code, created: true, provider };
    }
  }
  throw new Error('could not allocate a unique discount code');
}

async function issueDiscount(ctx: Ctx): Promise<string> {
  const r = await issueDiscountCode(ctx.tx, {
    tenantId: ctx.tenantId,
    journeyId: ctx.journey.id,
    percent: ctx.settings.discountPercent,
    expiresAt: ctx.journey.expires_at,
    checkoutSource: ctx.checkout.source,
  });
  return r.code;
}
