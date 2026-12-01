import pg from 'pg';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppDeps } from '../src/app.js';
import { createDb, type Db } from '../src/db/client.js';
import { processEvent } from '../src/modules/ingestion/processor.js';
import type { Queue } from '../src/queue/queue.js';
import { loadEnv, type Env } from '../src/env.js';
import { APP_URL, OWNER_URL } from './db-urls.js';

export const JWT_SECRET = 'test-secret-test-secret-test-secret-123';
export const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
export const SHOPIFY_API_KEY = 'test_client_id';
export const SHOPIFY_API_SECRET = 'shpss_test_app_secret';

export function testEnv(overrides: Partial<Record<string, string>> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: APP_URL,
    JWT_SECRET,
    CORS_ORIGINS: 'http://localhost:3000',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_AUTH_PER_MIN: '1000',
    RATE_LIMIT_GLOBAL_PER_MIN: '10000',
    ENCRYPTION_KEY,
    SHOPIFY_API_KEY,
    SHOPIFY_API_SECRET,
    APP_URL: 'http://localhost:3000',
    WEBHOOK_BASE_URL: 'https://api.test',
    WORKER_ENABLED: 'false',
    ...overrides,
  });
}

export async function makeApp(
  overrides: Partial<Record<string, string>> = {},
  deps: AppDeps = {},
): Promise<FastifyInstance> {
  const app = await buildApp(testEnv(overrides), { queue: new RecordingQueue(), ...deps });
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
  await c.query(
    'TRUNCATE privacy_requests, orders, checkouts, customers, webhook_events, webhook_keys, shopify_oauth_states, shopify_shops, audit_log, refresh_tokens, users, tenants RESTART IDENTITY CASCADE',
  );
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

/** Queue double: records jobs so tests can drain them deterministically. */
export class RecordingQueue implements Queue {
  jobs: { name: string; data: Record<string, unknown>; singletonKey?: string }[] = [];
  async start() {}
  async stop() {}
  async enqueue(name: string, data: Record<string, unknown>, opts: { singletonKey?: string } = {}) {
    if (
      opts.singletonKey &&
      this.jobs.some((j) => j.name === name && j.singletonKey === opts.singletonKey)
    )
      return;
    this.jobs.push({ name, data, singletonKey: opts.singletonKey });
  }
  async work() {}
  async schedule() {}
}

let sharedDb: Db | undefined;
export function testDb(): Db {
  sharedDb ??= createDb(APP_URL, 5);
  return sharedDb;
}

/** Runs every queued ingest job through the real processor, in FIFO order. */
export async function drain(queue: RecordingQueue): Promise<void> {
  while (queue.jobs.length) {
    const job = queue.jobs.shift()!;
    if (job.name === 'ingest.process') {
      await processEvent(testDb(), job.data as { eventId: string; tenantId: string }).catch(
        () => undefined,
      );
    }
  }
}

export async function ownerQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  q: string,
  params: unknown[] = [],
) {
  const c = ownerClient();
  await c.connect();
  try {
    return await c.query<T>(q, params);
  } finally {
    await c.end();
  }
}

export async function insertShop(tenantId: string, shop = 'acme.myshopify.com') {
  await ownerQuery(
    `INSERT INTO shopify_shops (tenant_id, shop_domain, access_token_enc, scopes, webhooks_registered) VALUES ($1, $2, 'v1:x:y:z', 'read_orders,read_customers', true)`,
    [tenantId, shop],
  );
}
