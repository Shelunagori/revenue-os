import { sql } from 'kysely';
import { withContext, type Db } from '../../db/client.js';
import { decrypt } from '../../lib/crypto.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { WEBHOOK_TOPICS } from './client.js';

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
    const enc = await withContext(
      db,
      ctx,
      async (tx) =>
        (
          await tx
            .selectFrom('shopify_shops')
            .select('access_token_enc')
            .where('shop_domain', '=', s.shop_domain)
            .executeTakeFirst()
        )?.access_token_enc,
    );
    if (!enc) continue;
    try {
      await deps.shopify.registerWebhooks(
        s.shop_domain,
        decrypt(enc, deps.env.ENCRYPTION_KEY),
        `${deps.env.WEBHOOK_BASE_URL}/webhooks/shopify`,
        WEBHOOK_TOPICS,
      );
      await withContext(db, ctx, (tx) =>
        tx
          .updateTable('shopify_shops')
          .set({ webhooks_registered: true, updated_at: new Date() })
          .where('shop_domain', '=', s.shop_domain)
          .execute(),
      );
      ok++;
    } catch {
      await withContext(db, ctx, (tx) =>
        tx
          .updateTable('shopify_shops')
          .set({ updated_at: new Date() })
          .where('shop_domain', '=', s.shop_domain)
          .execute(),
      );
    }
  }
  return ok;
}
