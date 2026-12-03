/**
 * One-off: exchange legacy non-expiring Shopify offline tokens for expiring ones.
 * Each shop's new tokens are written atomically; a failure leaves the shop untouched.
 * Prints counts only (never tokens or shop domains).
 */
import { createDb } from '../db/client.js';
import { loadEnv } from '../env.js';
import { HttpShopifyClient } from '../modules/shopify/client.js';
import { migrateLegacyTokens } from '../modules/shopify/tokens.js';

const env = loadEnv();
const db = createDb(env.DATABASE_URL, 2);
const shopify = new HttpShopifyClient(
  env.SHOPIFY_API_KEY,
  env.SHOPIFY_API_SECRET,
  env.SHOPIFY_API_VERSION,
);
const migrated = await migrateLegacyTokens(db, { env, shopify }, new Date(), 100);
// eslint-disable-next-line no-console -- CLI output (counts only)
console.log(JSON.stringify({ migrated }));
await db.destroy();
