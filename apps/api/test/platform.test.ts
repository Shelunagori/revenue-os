import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  appClient,
  insertPlatformAdmin,
  makeApp,
  ownerClient,
  register,
  resetDb,
} from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(resetDb);

async function loginAdmin() {
  const admin = await insertPlatformAdmin();
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email: admin.email, password: admin.password },
  });
  return { ...admin, token: res.json().accessToken as string, res };
}

const listTenants = (token: string, reason?: string) =>
  app.inject({
    method: 'GET',
    url: `/api/v1/platform/tenants${reason !== undefined ? `?reason=${encodeURIComponent(reason)}` : ''}`,
    headers: { authorization: `Bearer ${token}` },
  });

describe('platform_admin cross-tenant path', () => {
  it('platform_admin can log in and /me returns no tenant', async () => {
    const { token, res } = await loginAdmin();
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ role: 'platform_admin', tenantId: null });
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().tenant).toBeNull();
  });

  it('lists all tenants with a reason, and audits the access', async () => {
    await register(app, 'a@a.test', 'Tenant A');
    await register(app, 'b@b.test', 'Tenant B');
    const { token, id } = await loginAdmin();
    const res = await listTenants(token, 'support ticket #123');
    expect(res.statusCode).toBe(200);
    expect(
      res
        .json()
        .tenants.map((t: { name: string }) => t.name)
        .sort(),
    ).toEqual(['Tenant A', 'Tenant B']);
    const o = ownerClient();
    await o.connect();
    const audit = await o.query(
      `SELECT actor_user_id, meta FROM audit_log WHERE action = 'platform.tenants.list'`,
    );
    await o.end();
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: id,
      meta: { reason: 'support ticket #123' },
    });
  });

  it('requires a reason (400)', async () => {
    const { token } = await loginAdmin();
    expect((await listTenants(token)).statusCode).toBe(400);
    expect((await listTenants(token, 'x')).statusCode).toBe(400);
  });

  it('merchant owner gets 403 on the platform route', async () => {
    const { body } = await register(app);
    expect((await listTenants(body.accessToken, 'just looking')).statusCode).toBe(403);
  });

  it('RLS: platform_admin gets NO cross-tenant visibility on normal tables', async () => {
    await register(app, 'a@a.test', 'Tenant A');
    const { id } = await loginAdmin();
    const c = appClient();
    await c.connect();
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', '', true), set_config('app.user_id', $1, true)`,
      [id],
    );
    const tenants = await c.query('SELECT * FROM tenants');
    const users = await c.query('SELECT id FROM users');
    await c.query('ROLLBACK');
    await c.end();
    expect(tenants.rowCount).toBe(0);
    expect(users.rows.map((r) => r.id)).toEqual([id]); // only self
  });

  it('DB function rejects a non-platform actor even if called directly', async () => {
    const { body } = await register(app);
    const c = appClient();
    await c.connect();
    await expect(
      c.query(`SELECT * FROM platform_list_tenants($1, 'trying my luck', NULL, NULL)`, [
        body.user.id,
      ]),
    ).rejects.toThrow(/platform access denied/);
    await c.end();
  });

  it('DB function rejects a missing reason even for a real platform_admin', async () => {
    const admin = await insertPlatformAdmin();
    const c = appClient();
    await c.connect();
    await expect(
      c.query(`SELECT * FROM platform_list_tenants($1, '', NULL, NULL)`, [admin.id]),
    ).rejects.toThrow(/reason/);
    await c.end();
  });

  it('a forged JWT claiming platform_admin for a merchant user is rejected by the DB check', async () => {
    // Simulates a JWT-layer bug: route guard passes, but DB re-checks the actor.
    const { body } = await register(app);
    const { SignJWT } = await import('jose');
    const { JWT_SECRET } = await import('./helpers.js');
    const forged = await new SignJWT({ tid: null, role: 'platform_admin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(body.user.id)
      .setIssuer('revenue-os')
      .setAudience('revenue-os-api')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(JWT_SECRET));
    expect((await listTenants(forged, 'escalation attempt')).statusCode).toBe(403);
  });
});
