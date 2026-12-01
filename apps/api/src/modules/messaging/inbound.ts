import { withContext, type Db } from '../../db/client.js';
import type { Queue } from '../../queue/queue.js';
import { recordConsent } from '../compliance/consent.js';
import { classifyInbound } from '../compliance/keywords.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { stopContact } from '../journeys/engine.js';
import { journeyEvent } from '../journeys/events.js';
import { replies } from './templates.js';

export interface InboundSms {
  /** Tenants this message concerns (shared sender number -> every tenant that texted this phone). */
  tenantIds: string[];
  provider: 'simulated' | 'twilio';
  providerMessageId: string;
  from: string;
  body: string;
}

const OPEN = ['scheduled', 'active', 'holdout'] as const;

/**
 * Applies an inbound SMS for each tenant: stores it (idempotent on the
 * provider message id), then acts on the intent:
 *  - opt_out (STOP...): revoke SMS + voice, end open journeys, cancel pending contact
 *  - opt_in (START):    re-grant SMS only (voice needs its own explicit consent)
 *  - help:              informational reply
 *  - human:             route the call to a human closer
 * Returns the reply text to send back (first tenant), or null.
 */
export async function handleInbound(
  db: Db,
  _queue: Queue,
  _deps: JourneyDeps,
  msg: InboundSms,
  now: Date = new Date(),
): Promise<string | null> {
  const intent = classifyInbound(msg.body);
  let reply: string | null = null;

  for (const tenantId of msg.tenantIds) {
    const r = await withContext(db, { tenantId, userId: null }, async (tx) => {
      const journeys = await tx
        .selectFrom('recovery_journeys as j')
        .innerJoin('checkouts as c', 'c.id', 'j.checkout_id')
        .select(['j.id', 'j.status'])
        .where('c.phone_e164', '=', msg.from)
        .where('j.status', 'in', [...OPEN])
        .orderBy('j.created_at', 'desc')
        .execute();

      const stored = await tx
        .insertInto('inbound_messages')
        .values({
          tenant_id: tenantId,
          journey_id: journeys[0]?.id ?? null,
          provider: msg.provider,
          provider_message_id: msg.providerMessageId,
          from_e164: msg.from,
          body: msg.body.slice(0, 1600),
          intent,
          received_at: now,
        })
        .onConflict((oc) => oc.constraint('inbound_messages_idem').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!stored) return null; // replay

      const store = (
        await tx
          .selectFrom('tenants')
          .select('name')
          .where('id', '=', tenantId)
          .executeTakeFirstOrThrow()
      ).name;
      const evidence = { inbound_message_id: stored.id, keyword: msg.body.trim().slice(0, 20) };

      for (const j of journeys)
        await journeyEvent(tx, tenantId, j.id, 'reply_received', { intent });

      switch (intent) {
        case 'opt_out': {
          for (const channel of ['sms', 'voice'] as const) {
            await recordConsent(tx, tenantId, {
              phone: msg.from,
              channel,
              action: 'revoked',
              source: 'keyword',
              occurredAt: now,
              evidence,
            });
          }
          for (const j of journeys.filter((x) => x.status !== 'holdout')) {
            await tx
              .updateTable('recovery_journeys')
              .set({
                status: 'opted_out',
                next_step: null,
                next_step_at: null,
                ended_at: now,
                updated_at: now,
              })
              .where('id', '=', j.id)
              .execute();
            await stopContact(tx, j.id, now);
            await journeyEvent(tx, tenantId, j.id, 'opted_out', { via: 'keyword' });
          }
          return replies.optOut(store);
        }
        case 'opt_in':
          await recordConsent(tx, tenantId, {
            phone: msg.from,
            channel: 'sms',
            action: 'granted',
            source: 'keyword',
            occurredAt: now,
            evidence,
          });
          return replies.optIn(store);
        case 'help':
          return replies.help(store);
        case 'human': {
          for (const j of journeys) {
            await tx
              .updateTable('recovery_journeys')
              .set({ human_requested: true, updated_at: now })
              .where('id', '=', j.id)
              .execute();
            await tx
              .updateTable('call_tasks')
              .set({ target: 'human', reason: 'customer_request', updated_at: now })
              .where('journey_id', '=', j.id)
              .where('status', '=', 'pending')
              .execute();
            await journeyEvent(tx, tenantId, j.id, 'human_requested');
          }
          return null;
        }
        default:
          return null;
      }
    });
    reply ??= r;
  }
  return reply;
}
