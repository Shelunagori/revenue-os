import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appClient, makeApp, ownerQuery, register, resetDb } from './helpers.js';

const TABLES = [
  'shopify_shops',
  'shopify_oauth_states',
  'webhook_keys',
  'webhook_events',
  'customers',
  'checkouts',
  'orders',
  'privacy_requests',
];

let app: FastifyInstance;
let a: { tenantId: string; userId: string };
let b: { tenantId: string; userId: string };

beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await resetDb();
  const ra = await register(app, 'a@a.test', 'Tenant A');
  const rb = await register(app, 'b@b.test', 'Tenant B');
  a = { tenantId: ra.body.user.tenantId, userId: ra.body.user.id };
  b = { tenantId: rb.body.user.tenantId, userId: rb.body.user.id };
  for (const t of [a, b]) {
    const n = t === a ? 'a' : 'b';
    await ownerQuery(`INSERT INTO shopify_shops (tenant_id, shop_domain) VALUES ($1, $2)`, [
      t.tenantId,
      `${n}.myshopify.com`,
    ]);
    await ownerQuery(
      `INSERT INTO shopify_oauth_states (nonce, tenant_id, user_id, shop_domain, expires_at) VALUES ($1, $2, $3, $4, now() + interval '5 min')`,
      [`nonce-${n}`, t.tenantId, t.userId, `${n}.myshopify.com`],
    );
    await ownerQuery(
      `INSERT INTO webhook_keys (id, tenant_id, secret_enc) VALUES ($1, $2, 'v1:x')`,
      [`whk_${n.repeat(16)}`, t.tenantId],
    );
    await ownerQuery(
      `INSERT INTO webhook_events (tenant_id, source, topic, external_id, payload) VALUES ($1, 'generic', 'sale', 'e1', '{}')`,
      [t.tenantId],
    );
    await ownerQuery(
      `INSERT INTO customers (tenant_id, source, external_id) VALUES ($1, 'generic', 'c1')`,
      [t.tenantId],
    );
    await ownerQuery(
      `INSERT INTO checkouts (tenant_id, source, external_id, status) VALUES ($1, 'generic', 'k1', 'open')`,
      [t.tenantId],
    );
    await ownerQuery(
      `INSERT INTO orders (tenant_id, source, external_id, currency, total_minor, source_updated_at) VALUES ($1, 'generic', 'o1', 'EUR', 1, now())`,
      [t.tenantId],
    );
    await ownerQuery(`INSERT INTO privacy_requests (tenant_id, kind) VALUES ($1, 'shop_redact')`, [
      t.tenantId,
    ]);
  }
});

async function asTenant(tenantId: string | null, q: string, params: unknown[] = []) {
  const c = appClient();
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId ?? '']);
    return await c.query(q, params);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.end();
  }
}

describe('RLS on Phase 2 tables', () => {
  for (const t of TABLES) {
    it(`${t}: tenant A sees only its own rows; no context sees nothing`, async () => {
      const rows = (await asTenant(a.tenantId, `SELECT tenant_id FROM ${t}`)).rows;
      expect(rows.length).toBe(1);
      expect(rows[0].tenant_id).toBe(a.tenantId);
      expect((await asTenant(null, `SELECT * FROM ${t}`)).rowCount).toBe(0);
    });

    it(`${t}: tenant A cannot update tenant B rows`, async () => {
      const r = await asTenant(
        a.tenantId,
        `UPDATE ${t} SET tenant_id = tenant_id WHERE tenant_id = $1`,
        [b.tenantId],
      );
      expect(r.rowCount).toBe(0);
    });
  }

  it('tenant A cannot insert into tenant B', async () => {
    await expect(
      asTenant(
        a.tenantId,
        `INSERT INTO checkouts (tenant_id, source, external_id, status) VALUES ($1, 'generic', 'x', 'open')`,
        [b.tenantId],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('tenant A cannot delete tenant B commerce rows', async () => {
    for (const t of ['customers', 'checkouts', 'orders', 'webhook_events']) {
      const r = await asTenant(a.tenantId, `DELETE FROM ${t} WHERE tenant_id = $1`, [b.tenantId]);
      expect(r.rowCount, t).toBe(0);
    }
  });

  it('app_user cannot delete integrations or privacy requests at all', async () => {
    for (const t of ['shopify_shops', 'webhook_keys', 'privacy_requests', 'shopify_oauth_states']) {
      await expect(asTenant(a.tenantId, `DELETE FROM ${t}`), t).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  it('a shop domain is globally unique: tenant B cannot claim tenant A shop', async () => {
    await expect(
      asTenant(
        b.tenantId,
        `INSERT INTO shopify_shops (tenant_id, shop_domain) VALUES ($1, 'a.myshopify.com')`,
        [b.tenantId],
      ),
    ).rejects.toThrow(/duplicate key/);
  });
});
