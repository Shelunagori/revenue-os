import { sql } from 'kysely';
import { withContext, type Db } from '../../db/client.js';
import { QUEUES, type Queue } from '../../queue/queue.js';

export interface InboundEvent {
  tenantId: string;
  source: 'shopify' | 'generic';
  topic: string;
  externalId: string;
  occurredAt: string | null;
  payload: unknown;
}

/**
 * Inbox pattern: persist first (idempotent on tenant+source+external_id), ack fast,
 * process async. The job is enqueued AFTER commit; if that enqueue is lost (crash),
 * the sweeper picks the row up, so no event is ever dropped.
 */
export async function acceptEvent(
  db: Db,
  queue: Queue,
  e: InboundEvent,
): Promise<{ duplicate: boolean; eventId?: string }> {
  const inserted = await withContext(db, { tenantId: e.tenantId, userId: null }, (tx) =>
    tx
      .insertInto('webhook_events')
      .values({
        tenant_id: e.tenantId,
        source: e.source,
        topic: e.topic,
        external_id: e.externalId,
        occurred_at: e.occurredAt,
        payload: JSON.stringify(e.payload),
      })
      .onConflict((oc) => oc.constraint('webhook_events_idempotency').doNothing())
      .returning('id')
      .executeTakeFirst(),
  );
  if (!inserted) return { duplicate: true };
  await queue
    .enqueue(
      QUEUES.ingestProcess,
      { eventId: inserted.id, tenantId: e.tenantId },
      { singletonKey: inserted.id },
    )
    .catch(() => undefined); // sweeper is the safety net
  return { duplicate: false, eventId: inserted.id };
}

export async function sweepStuckEvents(
  db: Db,
  queue: Queue,
  olderThanSec = 60,
  limit = 500,
): Promise<number> {
  const { rows } = await sql<{ id: string; tenant_id: string }>`
    SELECT * FROM webhook_events_stuck(${olderThanSec}, ${limit})`.execute(db);
  for (const r of rows) {
    await queue.enqueue(
      QUEUES.ingestProcess,
      { eventId: r.id, tenantId: r.tenant_id },
      { singletonKey: r.id },
    );
  }
  return rows.length;
}
