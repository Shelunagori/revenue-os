/**
 * Prepares a fresh (non-demo) tenant for the k6 wallet race:
 * N credited orders with fee entries, a webhook key, and an owner login.
 * Prints JSON for k6 (__ENV). Uses the real ledger code through the app role.
 */
import { randomUUID } from 'node:crypto';
import { createDb, withContext } from '../db/client.js';
import { encrypt } from '../lib/crypto.js';
import { postEntry } from '../modules/billing/ledger.js';
import { hashPassword } from '../modules/auth/passwords.js';

const url = process.env.DATABASE_URL;
const key = process.env.ENCRYPTION_KEY;
if (!url || !key) throw new Error('DATABASE_URL and ENCRYPTION_KEY are required');
const orders = Number(process.env.K6_ORDERS ?? 200);
const db = createDb(url, 4);
const tenantId = randomUUID();
const userId = randomUUID();
const email = `k6.${Date.now()}@load.test`;
const password = 'k6-load-password';
const keyId = `whk_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
const secret = `whsec_${randomUUID().replace(/-/g, '')}`;

await withContext(db, { tenantId, userId }, async (tx) => {
  await tx
    .insertInto('tenants')
    .values({ id: tenantId, name: 'k6 Load Store', slug: `k6-${tenantId.slice(0, 8)}` })
    .execute();
  await tx
    .insertInto('users')
    .values({
      id: userId,
      tenant_id: tenantId,
      email,
      password_hash: await hashPassword(password),
      role: 'owner',
    })
    .execute();
  await tx
    .insertInto('tenant_settings')
    .values({ tenant_id: tenantId, simulated_mode: true })
    .execute();
  await tx
    .insertInto('webhook_keys')
    .values({
      id: keyId,
      tenant_id: tenantId,
      label: 'k6',
      secret_enc: encrypt(secret, key),
      created_by: userId,
    })
    .execute();
  await postEntry(tx, {
    tenantId,
    kind: 'topup',
    idempotencyKey: 'k6:seed',
    description: 'k6 seed',
    currency: 'USD',
    creditWallet: 100_000,
    debitKind: 'topup_clearing',
  });
  for (let i = 0; i < orders; i++) {
    const checkoutId = randomUUID();
    const orderId = randomUUID();
    const journeyId = randomUUID();
    const now = new Date();
    await tx
      .insertInto('checkouts')
      .values({
        id: checkoutId,
        tenant_id: tenantId,
        source: 'generic',
        external_id: `k6c${i}`,
        status: 'completed',
      })
      .execute();
    await tx
      .insertInto('orders')
      .values({
        id: orderId,
        tenant_id: tenantId,
        source: 'generic',
        external_id: `k6o${i}`,
        currency: 'USD',
        total_minor: 10_000,
        source_created_at: now,
        source_updated_at: now,
      } as never)
      .execute();
    await tx
      .insertInto('recovery_journeys')
      .values({
        id: journeyId,
        tenant_id: tenantId,
        checkout_id: checkoutId,
        status: 'recovered',
        is_holdout: false,
        holdout_bucket: 50,
        started_at: now,
        expires_at: new Date(now.getTime() + 72 * 3600_000),
        recovered_order_id: orderId,
      } as never)
      .execute();
    const { entryId } = await postEntry(tx, {
      tenantId,
      kind: 'fee',
      idempotencyKey: `fee:${orderId}`,
      description: 'k6 fee',
      currency: 'USD',
      debitWallet: 1500,
      creditKind: 'platform_revenue',
      orderId,
    });
    await tx
      .insertInto('credits')
      .values({
        tenant_id: tenantId,
        order_id: orderId,
        journey_id: journeyId,
        status: 'credited',
        reasons: ['link_click'],
        fee_bps: 1500,
        order_amount_minor: 10_000,
        order_currency: 'USD',
        order_amount_billing_minor: 10_000,
        fee_minor: 1500,
        fee_currency: 'USD',
        fee_entry_id: entryId,
        evaluated_at: now,
      } as never)
      .execute();
  }
});
console.log(JSON.stringify({ tenantId, email, password, keyId, secret, orders }));
await db.destroy();
