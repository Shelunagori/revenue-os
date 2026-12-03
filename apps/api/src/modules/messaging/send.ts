import { withContext, type Db } from '../../db/client.js';
import { decrypt } from '../../lib/crypto.js';
import { canContact } from '../compliance/consent.js';
import { candidateZones, isAllowedAt, nextAllowedAt } from '../compliance/quiet-hours.js';
import { safeError } from '../ingestion/processor.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { journeyEvent } from '../journeys/events.js';
import { isDemoTenant } from '../journeys/settings.js';

/**
 * Sends one queued message AT MOST ONCE.
 * tx1: lock, re-check every gate at send time (journey still active, consent,
 *      quiet hours). Outside quiet hours the message is rescheduled (send_after)
 *      to the next allowed window while the journey window is open, else cancelled.
 *      Registers a Shopify discount if needed, claims queued->sending.
 * then: call the provider (outside any transaction).
 * tx2: record the outcome.
 * A crash between claim and outcome leaves the row in 'sending': it is never resent.
 */
export async function sendMessage(
  db: Db,
  deps: JourneyDeps,
  job: { tenantId: string; messageId: string },
  now: Date = new Date(),
  /** Demo "Preview at 9:00 AM": `now` is the shopper's window opening. Simulated messages only. */
  opts: { preview?: boolean } = {},
) {
  const ctx = { tenantId: job.tenantId, userId: null };
  const claimed = await withContext(db, ctx, async (tx) => {
    const m = await tx
      .selectFrom('outbound_messages')
      .selectAll()
      .where('id', '=', job.messageId)
      .forUpdate()
      .executeTakeFirst();
    if (!m || m.status !== 'queued') return null;
    if (opts.preview && m.provider !== 'simulated') return null; // never a real provider
    // Last line of defence, before any gate (consent, quiet hours, deferral): a demo
    // tenant's message is never handed to a real provider, even if it was stored as
    // one (e.g. queued before the tenant became a demo). The DB trigger forbids
    // storing new ones (migration 0010).
    if (m.provider !== 'simulated' && (await isDemoTenant(tx, job.tenantId))) {
      await tx
        .updateTable('outbound_messages')
        .set({ provider: 'simulated', updated_at: now })
        .where('id', '=', m.id)
        .execute();
      m.provider = 'simulated';
    }

    const cancel = async (reason: string) => {
      await tx
        .updateTable('outbound_messages')
        .set({ status: 'cancelled', error: reason, updated_at: now })
        .where('id', '=', m.id)
        .execute();
      if (m.journey_id)
        await journeyEvent(tx, job.tenantId, m.journey_id, 'sms_cancelled', {
          step: m.step,
          reason,
        });
      return null;
    };

    let zones: string[] = [];
    let windowCloses: Date | null = null;
    if (m.journey_id) {
      const j = await tx
        .selectFrom('recovery_journeys as j')
        .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
        .select(['j.status', 'j.expires_at', 'c.country_code', 'c.province_code', 'c.source'])
        .where('j.id', '=', m.journey_id)
        .executeTakeFirst();
      if (!j || j.status !== 'active') return cancel('journey_ended');
      windowCloses = new Date(j.expires_at);
      zones = candidateZones({
        phoneE164: m.to_e164,
        countryCode: j.country_code,
        province: j.province_code,
      });
    } else {
      zones = candidateZones({ phoneE164: m.to_e164 });
    }
    if (!(await canContact(tx, m.to_e164, 'sms', deps.env.PII_PEPPER)))
      return cancel('no_sms_consent');
    if (m.send_after && new Date(m.send_after) > now) return null; // not due yet
    if (!isAllowedAt(now, zones)) {
      // Delayed into the night: reschedule to the next allowed window if the
      // journey (attribution) window is still open; the ticker picks it up.
      const next = nextAllowedAt(now, zones);
      if (!next || (windowCloses && next >= windowCloses)) return cancel('window_closed');
      await tx
        .updateTable('outbound_messages')
        .set({ send_after: next, updated_at: now })
        .where('id', '=', m.id)
        .execute();
      if (m.journey_id) {
        await journeyEvent(tx, job.tenantId, m.journey_id, 'sms_deferred_quiet_hours', {
          step: m.step,
          until: next.toISOString(),
        });
      }
      return null;
    }

    if (m.step === 'sms2' && m.journey_id) {
      const d = await tx
        .selectFrom('discount_codes')
        .selectAll()
        .where('journey_id', '=', m.journey_id)
        .executeTakeFirst();
      if (d && d.provider === 'shopify' && !d.provider_ref) {
        const shop = await tx
          .selectFrom('shopify_shops')
          .select(['shop_domain', 'access_token_enc'])
          .where('uninstalled_at', 'is', null)
          .where('access_token_enc', 'is not', null)
          .orderBy('installed_at', 'desc')
          .executeTakeFirst();
        if (!shop?.access_token_enc) return cancel('shop_unavailable');
        const created = await deps.shopify.createDiscountCode(
          shop.shop_domain,
          decrypt(shop.access_token_enc, deps.env.ENCRYPTION_KEY),
          {
            code: d.code,
            percent: d.percent,
            endsAt: new Date(d.expires_at).toISOString(),
          },
        );
        await tx
          .updateTable('discount_codes')
          .set({ provider_ref: created.id })
          .where('id', '=', d.id)
          .execute();
      }
    }

    await tx
      .updateTable('outbound_messages')
      .set({ status: 'sending', updated_at: now })
      .where('id', '=', m.id)
      .execute();
    return m;
  });
  if (!claimed) return;

  const provider = claimed.provider === 'twilio' ? deps.twilio : deps.simulated;
  let outcome: {
    status: 'sent' | 'delivered' | 'failed';
    providerMessageId: string | null;
    error: string | null;
  };
  try {
    if (!provider) throw new Error('twilio_not_configured');
    const r = await provider.send({
      to: claimed.to_e164,
      body: claimed.body,
      ...(provider.name === 'twilio'
        ? { statusCallback: `${deps.env.WEBHOOK_BASE_URL}/webhooks/twilio/status` }
        : {}),
    });
    outcome = {
      status: provider.name === 'simulated' ? 'delivered' : 'sent',
      providerMessageId: r.providerMessageId,
      error: null,
    };
  } catch (e) {
    outcome = { status: 'failed', providerMessageId: null, error: safeError(e) };
  }

  await withContext(db, ctx, async (tx) => {
    await tx
      .updateTable('outbound_messages')
      .set({
        status: outcome.status,
        provider_message_id: outcome.providerMessageId,
        error: outcome.error,
        updated_at: new Date(),
      })
      .where('id', '=', claimed.id)
      .execute();
    if (claimed.journey_id) {
      await journeyEvent(
        tx,
        job.tenantId,
        claimed.journey_id,
        outcome.status === 'failed' ? 'sms_failed' : 'sms_sent',
        {
          step: claimed.step,
          provider: claimed.provider,
          ...(outcome.error ? { error: outcome.error } : {}),
        },
      );
    }
  });
}
