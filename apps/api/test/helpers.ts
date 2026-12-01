import pg from 'pg';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadEnv, type Env } from '../src/env.js';
import { APP_URL, OWNER_URL } from './db-urls.js';

export const JWT_SECRET = 'test-secret-test-secret-test-secret-123';

export function testEnv(overrides: Partial<Record<string, string>> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: APP_URL,
    JWT_SECRET,
    CORS_ORIGINS: 'http://localhost:3000',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_AUTH_PER_MIN: '1000',
    RATE_LIMIT_GLOBAL_PER_MIN: '10000',
    ...overrides,
  });
}

export async function makeApp(
  overrides: Partial<Record<string, string>> = {},
): Promise<FastifyInstance> {
  const app = await buildApp(testEnv(overrides));
  await app.ready();
  return app;
}

/** Owner connection: bypasses RLS. Only for test setup/assertions. */
export function ownerClient(): pg.Client {
  return new pg.Client({ connectionString: OWNER_URL });
}

/** App-role connection: subject to RLS, exactly like the API. */
export function appClient(): pg.Client {
  return new pg.Client({ connectionString: APP_URL });
}

export async function resetDb(): Promise<void> {
  const c = ownerClient();
  await c.connect();
  await c.query('TRUNCATE audit_log, refresh_tokens, users, tenants RESTART IDENTITY CASCADE');
  await c.end();
}

export async function insertPlatformAdmin(
  email = 'ops@revenue-os.dev',
  password = 'platform-pass-123',
) {
  const c = ownerClient();
  await c.connect();
  const id = randomUUID();
  await c.query(
    `INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES ($1, NULL, $2, $3, 'platform_admin')`,
    [id, email, await argon2.hash(password, { type: argon2.argon2id })],
  );
  await c.end();
  return { id, email, password };
}

export function cookieFrom(
  res: { headers: Record<string, unknown> },
  name = 'rt',
): string | undefined {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const hit = list.find((c: string) => c.startsWith(`${name}=`));
  return hit?.split(';')[0]?.slice(name.length + 1);
}

export function rawSetCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw.join('\n') : String(raw ?? '');
}

export async function register(
  app: FastifyInstance,
  email = 'owner@acme.test',
  tenantName = 'Acme Store',
) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { tenantName, email, password: 'correct-horse-9' },
  });
  return { res, body: res.json(), cookie: cookieFrom(res) };
}
