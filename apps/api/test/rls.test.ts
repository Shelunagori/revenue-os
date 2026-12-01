import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { appClient, makeApp, ownerClient, register, resetDb } from './helpers.js';

let app: FastifyInstance;
let c: pg.Client;
let tenantA: string;
let tenantB: string;
let userA: string;

beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await resetDb();
  const a = await register(app, 'a@a.test', 'Tenant A');
  const b = await register(app, 'b@b.test', 'Tenant B');
  tenantA = a.body.user.tenantId;
  tenantB = b.body.user.tenantId;
  userA = a.body.user.id;
  c = appClient();
  await c.connect();
});

async function asTenant<T>(
  tenantId: string | null,
  userId: string | null,
  q: string,
  params: unknown[] = [],
) {
  await c.query('BEGIN');
  await c.query(
    `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`,
    [tenantId ?? '', userId ?? ''],
  );
  try {
    return (await c.query(q, params)) as pg.QueryResult<T & pg.QueryResultRow>;
  } finally {
    await c.query('ROLLBACK').catch(() => {});
  }
}

describe('Row-Level Security (app_user role)', () => {
  it('app_user is not superuser, not BYPASSRLS, not table owner', async () => {
    const r = await c.query(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const own = await c.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE tableowner = current_user`,
    );
    expect(own.rows[0].n).toBe(0);
    await c.end();
  });

  it('with no context set, tenant tables return zero rows', async () => {
    for (const t of ['tenants', 'users', 'refresh_tokens', 'audit_log']) {
      const r = await asTenant(null, null, `SELECT * FROM ${t}`);
      expect(r.rowCount, t).toBe(0);
    }
    await c.end();
  });

  it('tenant A sees only tenant A users, tenants and audit rows', async () => {
    const users = await asTenant<{ tenant_id: string }>(
      tenantA,
      userA,
      'SELECT tenant_id FROM users',
    );
    expect(users.rows.map((r) => r.tenant_id)).toEqual([tenantA]);
    const tenants = await asTenant<{ id: string }>(tenantA, userA, 'SELECT id FROM tenants');
    expect(tenants.rows.map((r) => r.id)).toEqual([tenantA]);
    const audit = await asTenant<{ tenant_id: string }>(
      tenantA,
      userA,
      'SELECT tenant_id FROM audit_log',
    );
    expect(audit.rows.length).toBeGreaterThan(0);
    expect(new Set(audit.rows.map((r) => r.tenant_id))).toEqual(new Set([tenantA]));
    await c.end();
  });

  it('tenant A cannot read tenant B by id', async () => {
    const r = await asTenant(tenantA, userA, 'SELECT * FROM tenants WHERE id = $1', [tenantB]);
    expect(r.rowCount).toBe(0);
    await c.end();
  });

  it('tenant A cannot update tenant B rows (silently 0 rows)', async () => {
    const r = await asTenant(tenantA, userA, `UPDATE tenants SET name = 'pwned' WHERE id = $1`, [
      tenantB,
    ]);
    expect(r.rowCount).toBe(0);
    await c.end();
  });

  it('tenant A cannot insert a user into tenant B', async () => {
    await expect(
      asTenant(
        tenantA,
        userA,
        `INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES (gen_random_uuid(), $1, 'x@x.test', 'h', 'agent')`,
        [tenantB],
      ),
    ).rejects.toThrow(/row-level security/);
    await c.end();
  });

  it('tenant A cannot write audit rows attributed to tenant B', async () => {
    await expect(
      asTenant(tenantA, userA, `INSERT INTO audit_log (tenant_id, action) VALUES ($1, 'forged')`, [
        tenantB,
      ]),
    ).rejects.toThrow(/row-level security/);
    await c.end();
  });

  it('refresh tokens are visible only to their owning user', async () => {
    const r = await asTenant(tenantA, userA, 'SELECT user_id FROM refresh_tokens');
    expect(r.rows.every((x) => x.user_id === userA)).toBe(true);
    expect(r.rowCount).toBeGreaterThan(0);
    await c.end();
  });

  it('audit_log is append-only for app_user (no UPDATE/DELETE privilege)', async () => {
    await expect(asTenant(tenantA, userA, `UPDATE audit_log SET action = 'x'`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(asTenant(tenantA, userA, `DELETE FROM audit_log`)).rejects.toThrow(
      /permission denied/,
    );
    await c.end();
  });

  it('audit_log is append-only even for the owner (trigger)', async () => {
    const o = ownerClient();
    await o.connect();
    await expect(o.query(`UPDATE audit_log SET action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(o.query(`DELETE FROM audit_log`)).rejects.toThrow(/append-only/);
    await o.end();
    await c.end();
  });

  it('app_user cannot DELETE tenants or users', async () => {
    await expect(asTenant(tenantA, userA, `DELETE FROM users`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(asTenant(tenantA, userA, `DELETE FROM tenants`)).rejects.toThrow(
      /permission denied/,
    );
    await c.end();
  });

  it('every SECURITY DEFINER function pins search_path to pg_catalog, public (pg_temp last)', async () => {
    const r = await c.query(`
      SELECT p.proname, p.proconfig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname = 'public'`);
    expect(r.rowCount).toBeGreaterThanOrEqual(3);
    for (const row of r.rows) {
      expect(row.proconfig, row.proname).toContain('search_path=pg_catalog, public, pg_temp');
    }
    await c.end();
  });
});
