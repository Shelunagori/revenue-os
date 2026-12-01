import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QUEUE_URL } from './db-urls.js';

const TENANT_TABLES = [
  'tenants',
  'users',
  'refresh_tokens',
  'audit_log',
  'shopify_shops',
  'shopify_oauth_states',
  'webhook_keys',
  'webhook_events',
  'customers',
  'checkouts',
  'orders',
  'privacy_requests',
  'pgmigrations',
];

let c: pg.Client;
beforeEach(async () => {
  c = new pg.Client({ connectionString: QUEUE_URL });
  await c.connect();
});
afterEach(async () => {
  await c.end();
});

describe('queue_user (pg-boss) least privilege', () => {
  it('is a plain role: not superuser, no BYPASSRLS, no CREATEROLE/CREATEDB', async () => {
    const r = await c.query(
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user`,
    );
    expect(r.rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
    });
  });

  for (const t of TENANT_TABLES) {
    it(`cannot read ${t}`, async () => {
      await expect(c.query(`SELECT 1 FROM public.${t} LIMIT 1`)).rejects.toThrow(
        /permission denied/,
      );
    });
  }

  it('cannot call the auth / platform SECURITY DEFINER functions', async () => {
    await expect(c.query(`SELECT * FROM auth_user_by_email('a@b.co')`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(c.query(`SELECT * FROM shopify_shop_tenant('a.myshopify.com')`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('cannot create objects in public or new schemas', async () => {
    await expect(c.query(`CREATE TABLE public.sneaky (id int)`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(c.query(`CREATE SCHEMA sneaky`)).rejects.toThrow(/permission denied/);
  });

  it('owns the pgboss schema and can work in it', async () => {
    const r = await c.query(
      `SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'pgboss'`,
    );
    expect(r.rows[0].owner).toBe('queue_user');
    await c.query(`CREATE TABLE pgboss.probe (id int)`);
    await c.query(`DROP TABLE pgboss.probe`);
  });
});
