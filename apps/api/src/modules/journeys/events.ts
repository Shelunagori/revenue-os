import type { Tx } from '../../db/client.js';

/** Timeline entry. Never put PII in detail: it is streamed to the dashboard. */
export async function journeyEvent(
  tx: Tx,
  tenantId: string,
  journeyId: string,
  type: string,
  detail: Record<string, unknown> = {},
) {
  await tx
    .insertInto('journey_events')
    .values({ tenant_id: tenantId, journey_id: journeyId, type, detail: JSON.stringify(detail) })
    .execute();
}
