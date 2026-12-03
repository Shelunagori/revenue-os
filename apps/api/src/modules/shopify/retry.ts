import { sql } from 'kysely';
import { withContext, type Db } from '../../db/client.js';
import { shopAccessToken } from './tokens.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { safeShopifyError, WEBHOOK_TOPICS } from './client.js';
import { saveWebhookResults } from './webhooks.js';

/** Shops whose webhook registration failed at install: retried every 10 minutes. */
export async function retryWebhookRegistration(
  db: Db,
  deps: JourneyDeps,
  limit = 20,
): Promise<number> {
  const { rows } = await sql<{
    tenant_id: string;
    shop_domain: string;
  }>`SELECT * FROM shops_needing_webhooks(${limit})`.execute(db);
  let ok = 0;
  for (const s of rows) {
    const ctx = { tenantId: s.tenant_id, userId: null };
    let access: { shop: string; token: string } | null;
    try {
      access = await shopAccessToken(db, deps, { tenantId: s.tenant_id, shop: s.shop_domain });
    } catch {
      continue; // needs reauth or Shopify unavailable: next round / Reconnect
    }
    if (!access) continue;
    const results = await deps.shopify
      .registerWebhooks(
        s.shop_domain,
        access.token,
        `${deps.env.WEBHOOK_BASE_URL}/webhooks/shopify`,
        WEBHOOK_TOPICS,
      )
      .catch((e: unknown) =>
        WEBHOOK_TOPICS.map((topic) => ({
          topic,
          ok: false,
          error: safeShopifyError(e instanceof Error ? e.message : String(e)),
        })),
      );
    if (
      await withContext(db, ctx, (tx) => saveWebhookResults(tx, s.shop_domain, results, new Date()))
    )
      ok++;
  }
  return ok;
}
