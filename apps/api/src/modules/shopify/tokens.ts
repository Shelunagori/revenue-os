import { sql } from 'kysely';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { ShopifyTokenError, type ShopifyTokens } from './client.js';

/** Refresh this long before the access token expires (clock skew + request time). */
export const REFRESH_SKEW_MS = 5 * 60_000;

/** The shop's refresh token was refused (401/400): the merchant must press Reconnect. */
export class ShopReauthError extends Error {
  constructor(readonly shop: string) {
    super('Shopify store needs to be reconnected');
  }
}

type Deps = Pick<JourneyDeps, 'env' | 'shopify'>;

/** Columns to write for a fresh token set (both tokens encrypted; NULL expiry = legacy). */
export function tokenColumns(t: ShopifyTokens, key: string, now: Date) {
  const at = (s?: number) => (s ? new Date(now.getTime() + s * 1000) : null);
  return {
    access_token_enc: encrypt(t.accessToken, key),
    refresh_token_enc: t.refreshToken ? encrypt(t.refreshToken, key) : null,
    access_token_expires_at: at(t.expiresIn),
    refresh_token_expires_at: at(t.refreshTokenExpiresIn),
    needs_reauth: false,
  };
}

async function shopRow(tx: Tx, shop: string | undefined, lock: boolean) {
  let q = tx
    .selectFrom('shopify_shops')
    .select([
      'shop_domain',
      'access_token_enc',
      'refresh_token_enc',
      'access_token_expires_at',
      'needs_reauth',
    ])
    .where('uninstalled_at', 'is', null)
    .where('access_token_enc', 'is not', null);
  q = shop ? q.where('shop_domain', '=', shop) : q.orderBy('installed_at', 'desc');
  return (lock ? q.forUpdate() : q).executeTakeFirst();
}

const fresh = (expiresAt: Date | null, now: Date) =>
  !expiresAt || new Date(expiresAt).getTime() - now.getTime() > REFRESH_SKEW_MS;

/**
 * The ONLY way to get a usable Shopify access token. Expiring tokens are refreshed
 * shortly before expiry, serialized per shop by a row lock (Shopify retires the result
 * of a concurrent refresh), and both rotated tokens are stored in the same transaction.
 * 401/400 -> needs_reauth (persisted) + ShopReauthError. 429/5xx/network -> the old
 * refresh token is kept; the current access token is used while it is still valid,
 * otherwise the ShopifyTokenError propagates (caller retries later).
 * The refresh is an auth call (no side effects) held under the row lock on purpose,
 * bounded by the client's 10 s timeout.
 */
export async function shopAccessToken(
  db: Db,
  deps: Deps,
  job: { tenantId: string; shop?: string },
  now: Date = new Date(),
): Promise<{ shop: string; token: string } | null> {
  const ctx = { tenantId: job.tenantId, userId: null };
  const key = deps.env.ENCRYPTION_KEY;
  const quick = await withContext(db, ctx, (tx) => shopRow(tx, job.shop, false));
  if (!quick) return null;
  if (quick.needs_reauth) throw new ShopReauthError(quick.shop_domain);
  if (fresh(quick.access_token_expires_at, now))
    return { shop: quick.shop_domain, token: decrypt(quick.access_token_enc!, key) };

  const shop = quick.shop_domain;
  const out = await withContext(db, ctx, async (tx) => {
    const r = await shopRow(tx, shop, true); // per-shop lock
    if (!r) return { kind: 'gone' as const };
    if (r.needs_reauth) return { kind: 'reauth' as const };
    // another caller refreshed while we waited for the lock
    if (fresh(r.access_token_expires_at, now))
      return { kind: 'ok' as const, token: decrypt(r.access_token_enc!, key) };
    if (!r.refresh_token_enc) {
      await tx
        .updateTable('shopify_shops')
        .set({ needs_reauth: true, updated_at: now })
        .where('shop_domain', '=', shop)
        .execute();
      return { kind: 'reauth' as const };
    }
    try {
      const t = await deps.shopify.refreshToken(shop, decrypt(r.refresh_token_enc, key));
      await tx
        .updateTable('shopify_shops')
        .set({ ...tokenColumns(t, key, now), updated_at: now })
        .where('shop_domain', '=', shop)
        .execute();
      return { kind: 'ok' as const, token: t.accessToken };
    } catch (e) {
      if (e instanceof ShopifyTokenError && e.kind === 'reauth') {
        await tx
          .updateTable('shopify_shops')
          .set({ needs_reauth: true, updated_at: now })
          .where('shop_domain', '=', shop)
          .execute();
        return { kind: 'reauth' as const };
      }
      // transient: keep the old refresh token; use the access token while it lasts
      const exp = r.access_token_expires_at ? new Date(r.access_token_expires_at) : null;
      if (exp && exp > now)
        return { kind: 'ok' as const, token: decrypt(r.access_token_enc!, key) };
      return { kind: 'error' as const, error: e };
    }
  });
  if (out.kind === 'ok') return { shop, token: out.token };
  if (out.kind === 'reauth') throw new ShopReauthError(shop);
  if (out.kind === 'gone') return null;
  throw out.error;
}

/**
 * One-time exchange of legacy non-expiring tokens (future installs made before
 * expiring=1). New tokens are written in the same transaction that holds the row lock,
 * so the old token is replaced atomically; a failed exchange leaves the row untouched.
 */
export async function migrateLegacyTokens(
  db: Db,
  deps: Deps,
  now: Date = new Date(),
  limit = 20,
): Promise<number> {
  const { rows } = await sql<{
    tenant_id: string;
    shop_domain: string;
  }>`SELECT * FROM shops_with_legacy_tokens(${limit})`.execute(db);
  let migrated = 0;
  for (const s of rows) {
    const ok = await withContext(db, { tenantId: s.tenant_id, userId: null }, async (tx) => {
      const r = await shopRow(tx, s.shop_domain, true);
      if (!r || r.access_token_expires_at) return false;
      try {
        const t = await deps.shopify.migrateToken(
          s.shop_domain,
          decrypt(r.access_token_enc!, deps.env.ENCRYPTION_KEY),
        );
        await tx
          .updateTable('shopify_shops')
          .set({ ...tokenColumns(t, deps.env.ENCRYPTION_KEY, now), updated_at: now })
          .where('shop_domain', '=', s.shop_domain)
          .execute();
        return true;
      } catch {
        return false;
      }
    });
    if (ok) migrated++;
  }
  return migrated;
}
