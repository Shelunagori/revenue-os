import { createHmac } from 'node:crypto';
import type { Tx } from '../../db/client.js';

export type Channel = 'sms' | 'voice';
export type ConsentAction = 'granted' | 'revoked';
export type ConsentSource =
  | 'shopify_sms_marketing'
  | 'shopify_checkout_attribute'
  | 'generic_webhook'
  | 'keyword'
  | 'manual'
  | 'voice_request'
  | 'human_closer';

export interface ConsentInput {
  phone: string;
  channel: Channel;
  action: ConsentAction;
  source: ConsentSource;
  occurredAt: string | Date;
  evidence?: Record<string, unknown>;
}

/**
 * Append to the ledger. Skips an exact repeat of the current latest state
 * (same action + same occurred_at) so webhook replays don't add noise.
 */
export async function recordConsent(tx: Tx, tenantId: string, c: ConsentInput): Promise<boolean> {
  const occurred = new Date(c.occurredAt);
  const latest = await tx
    .selectFrom('consent_events')
    .select(['action', 'occurred_at'])
    .where('phone_e164', '=', c.phone)
    .where('channel', '=', c.channel)
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (
    latest &&
    latest.action === c.action &&
    new Date(latest.occurred_at).getTime() === occurred.getTime()
  )
    return false;
  await tx
    .insertInto('consent_events')
    .values({
      tenant_id: tenantId,
      phone_e164: c.phone,
      channel: c.channel,
      action: c.action,
      source: c.source,
      evidence: JSON.stringify(c.evidence ?? {}),
      occurred_at: occurred,
    })
    .execute();
  return true;
}

/** Current state = the latest event by the customer's own timeline (occurred_at). */
export async function currentConsent(
  tx: Tx,
  phone: string,
  channel: Channel,
): Promise<ConsentAction | 'none'> {
  const row = await tx
    .selectFrom('consent_events')
    .select('action')
    .where('phone_e164', '=', phone)
    .where('channel', '=', channel)
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return row?.action ?? 'none';
}

/* ---------------------------------------------------------------------------
 * Effective consent (what the engine and the send worker actually check).
 *  - explicit ledger events (latest by occurred_at), plus
 *  - voice implied by Shopify SMS marketing consent IF the merchant attestation
 *    is active and the SMS consent was collected at/after the attestation, minus
 *  - the suppression list (opt-outs that survived GDPR redaction): blocks any
 *    grant that is not newer than the suppression.
 * ------------------------------------------------------------------------- */

export type ConsentBasis = 'explicit' | 'attestation' | 'suppressed' | null;
export interface EffectiveConsent {
  state: ConsentAction | 'none';
  basis: ConsentBasis;
}

export function phoneHash(pepper: string, phone: string): Buffer {
  return createHmac('sha256', pepper).update(phone).digest();
}

async function latestEvent(tx: Tx, phone: string, channel: Channel) {
  return tx
    .selectFrom('consent_events')
    .select(['action', 'source', 'occurred_at'])
    .where('phone_e164', '=', phone)
    .where('channel', '=', channel)
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

export async function activeAttestation(tx: Tx): Promise<{ at: Date; version: string } | null> {
  const a = await tx
    .selectFrom('consent_attestations')
    .select(['action', 'created_at', 'statement_version'])
    .where('kind', '=', 'voice_calls_incl_ai')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return a?.action === 'attested'
    ? { at: new Date(a.created_at), version: a.statement_version }
    : null;
}

export async function effectiveConsent(
  tx: Tx,
  phone: string,
  channel: Channel,
  pepper: string,
): Promise<EffectiveConsent> {
  const explicit = await latestEvent(tx, phone, channel);
  let candidate: { state: ConsentAction; at: Date; basis: ConsentBasis } | null = explicit
    ? { state: explicit.action, at: new Date(explicit.occurred_at), basis: 'explicit' }
    : null;

  if (channel === 'voice') {
    const att = await activeAttestation(tx);
    const sms = att ? await latestEvent(tx, phone, 'sms') : undefined;
    if (att && sms && sms.action === 'granted' && sms.source === 'shopify_sms_marketing') {
      const at = new Date(sms.occurred_at);
      if (at >= att.at && (!candidate || at > candidate.at))
        candidate = { state: 'granted', at, basis: 'attestation' };
    }
  }

  const sup = await tx
    .selectFrom('suppression_list')
    .select('suppressed_at')
    .where('phone_hash', '=', phoneHash(pepper, phone))
    .executeTakeFirst();
  if (
    sup &&
    (!candidate || (candidate.state === 'granted' && candidate.at <= new Date(sup.suppressed_at)))
  ) {
    return { state: 'revoked', basis: 'suppressed' };
  }
  return candidate
    ? { state: candidate.state, basis: candidate.basis }
    : { state: 'none', basis: null };
}

export async function canContact(
  tx: Tx,
  phone: string,
  channel: Channel,
  pepper: string,
): Promise<boolean> {
  return (await effectiveConsent(tx, phone, channel, pepper)).state === 'granted';
}

export async function effectiveConsentState(tx: Tx, phone: string, pepper: string) {
  const [sms, voice] = [
    await effectiveConsent(tx, phone, 'sms', pepper),
    await effectiveConsent(tx, phone, 'voice', pepper),
  ];
  return {
    phone,
    sms: sms.state,
    smsBasis: sms.basis,
    voice: voice.state,
    voiceBasis: voice.basis,
  };
}
