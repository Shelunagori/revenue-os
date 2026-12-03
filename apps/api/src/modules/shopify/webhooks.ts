import type { FastifyBaseLogger } from 'fastify';
import type { Tx } from '../../db/client.js';
import type { WebhookTopicResult } from './client.js';

export type StoredTopics = Record<string, { ok: boolean; error: string | null; at: string }>;

/**
 * Persist each topic's outcome; the shop counts as registered only when every topic
 * succeeded. Failures are logged with Shopify's (redacted) error text, never a token.
 */
export async function saveWebhookResults(
  tx: Tx,
  shop: string,
  results: WebhookTopicResult[],
  now: Date,
  log?: Pick<FastifyBaseLogger, 'warn'>,
) {
  const topics: StoredTopics = {};
  for (const r of results) {
    topics[r.topic] = { ok: r.ok, error: r.error, at: now.toISOString() };
    if (!r.ok)
      log?.warn({ shop, topic: r.topic, shopifyError: r.error }, 'shopify webhook topic failed');
  }
  const allOk = results.length > 0 && results.every((r) => r.ok);
  await tx
    .updateTable('shopify_shops')
    .set({ webhook_topics: JSON.stringify(topics), webhooks_registered: allOk, updated_at: now })
    .where('shop_domain', '=', shop)
    .execute();
  return allOk;
}
