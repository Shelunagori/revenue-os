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
export const PII_PEPPER = 'test-pepper-test-pepper-test-pepper-0001';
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
    PII_PEPPER,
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
    'TRUNCATE fx_rates, topups, refunds, credits, link_clicks, tracked_links, journal_postings, journal_entries, ledger_accounts, suppression_list, consent_attestations, discount_codes, call_tasks, inbound_messages, outbound_messages, journey_events, recovery_journeys, consent_events, tenant_settings, privacy_requests, orders, checkouts, customers, webhook_events, webhook_keys, shopify_oauth_states, shopify_shops, audit_log, refresh_tokens, users, tenants RESTART IDENTITY CASCADE',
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
  opts: { topup?: number | false } = {},
) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { tenantName, email, password: 'correct-horse-9' },
  });
  const body = res.json();
  // Prepaid model: contact is paused at a zero balance, so test tenants start funded
  // (simulated top-up through the real API) unless a test opts out.
  if (res.statusCode === 201 && opts.topup !== false) {
    await app.inject({
      method: 'POST',
      url: '/api/v1/billing/topups',
      headers: { authorization: `Bearer ${body.accessToken}` },
      payload: { amountMajor: opts.topup ?? 500 },
    });
  }
  return { res, body, cookie: cookieFrom(res) };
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
      // Fixed clock: fixtures are dated 2026-12-01, keep tests independent of wall time.
      await processEvent(
        testDb(),
        job.data as { eventId: string; tenantId: string },
        new Date('2026-12-01T10:01:00Z'),
        { piiPepper: PII_PEPPER },
      ).catch(() => undefined);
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

/* ----------------------------- Phase 3 helpers ----------------------------- */
import type { JourneyDeps } from '../src/modules/journeys/deps.js';
import { advanceJourney, tickJourneys } from '../src/modules/journeys/engine.js';
import { sendMessage } from '../src/modules/messaging/send.js';
import { SimulatedSmsProvider } from '../src/modules/messaging/providers.js';
import { FakeLlm } from '../src/modules/llm/providers.js';
import { SimulatedVoiceProvider } from '../src/modules/voice/providers.js';
import { placeAiCall } from '../src/modules/voice/core.js';
import { evaluateCredit, tagCreditedOrder } from '../src/modules/billing/credits.js';
import type { ShopifyClient, ShopifyTokens } from '../src/modules/shopify/client.js';

export class FakeShopifyClient implements ShopifyClient {
  discounts: { shop: string; code: string; percent: number; endsAt: string }[] = [];
  async exchangeCode() {
    return { accessToken: 'shpat_fake', scope: 'read_orders,read_customers,write_discounts' };
  }
  async refreshToken(_shop: string, _refreshToken: string): Promise<ShopifyTokens> {
    return {
      accessToken: 'shpat_refreshed',
      scope: '',
      expiresIn: 3600,
      refreshToken: 'shprt_refreshed',
      refreshTokenExpiresIn: 7776000,
    };
  }
  async migrateToken(_shop: string, _legacy: string): Promise<ShopifyTokens> {
    return {
      accessToken: 'shpat_migrated',
      scope: '',
      expiresIn: 3600,
      refreshToken: 'shprt_migrated',
      refreshTokenExpiresIn: 7776000,
    };
  }
  async registerWebhooks(_s: string, _t: string, _u: string, topics: string[]) {
    return topics.map((topic) => ({ topic, ok: true, error: null }));
  }
  async createDiscountCode(
    shop: string,
    _token: string,
    d: { code: string; percent: number; endsAt: string },
  ) {
    this.discounts.push({ shop, ...d });
    return { id: `gid://shopify/DiscountCodeNode/${this.discounts.length}` };
  }
  charges: { shop: string; name: string; amount: string; returnUrl: string; test: boolean }[] = [];
  chargeStatus: Record<string, string> = {};
  tags: { shop: string; orderGid: string; tags: string[] }[] = [];
  failTagging = false;
  async createOneTimeCharge(
    shop: string,
    _token: string,
    c: { name: string; amount: string; returnUrl: string; test: boolean },
  ) {
    this.charges.push({ shop, ...c });
    const id = `gid://shopify/AppPurchaseOneTime/${this.charges.length}`;
    this.chargeStatus[id] ??= 'PENDING';
    return { id, confirmationUrl: `https://${shop}/admin/charges/${this.charges.length}/confirm` };
  }
  async getOneTimeCharge(_shop: string, _token: string, id: string) {
    return { id, status: this.chargeStatus[id] ?? 'PENDING' };
  }
  async tagOrder(shop: string, _token: string, orderGid: string, tags: string[]) {
    if (this.failTagging) throw new Error('shopify down');
    this.tags.push({ shop, orderGid, tags });
  }
}

export function testJourneyDeps(over: Partial<JourneyDeps> = {}): JourneyDeps {
  return {
    env: testEnv(),
    shopify: new FakeShopifyClient(),
    simulated: new SimulatedSmsProvider(),
    twilio: null,
    llm: new FakeLlm(),
    voice: { simulated: new SimulatedVoiceProvider(), twilio: null },
    ...over,
  };
}

/** One scheduler pass at `now`: tick, then run every advance/send job it produced. */
export async function runJourneys(
  queue: RecordingQueue,
  now: Date,
  deps: JourneyDeps = testJourneyDeps(),
) {
  const drainJobs = async () => {
    for (let guard = 0; guard < 100 && queue.jobs.length; guard++) {
      const job = queue.jobs.shift()!;
      if (job.name === 'journey.advance')
        await advanceJourney(testDb(), queue, deps, job.data as never, now);
      else if (job.name === 'message.send')
        await sendMessage(testDb(), deps, job.data as never, now);
      else if (job.name === 'call.place')
        await placeAiCall(testDb(), queue, deps, job.data as never, now);
      else if (job.name === 'billing.evaluate')
        await evaluateCredit(testDb(), queue, deps, job.data as never, now);
      else if (job.name === 'billing.tag')
        await tagCreditedOrder(testDb(), deps, job.data as never).catch(() => undefined);
      else if (job.name === 'ingest.process')
        await processEvent(testDb(), job.data as never, now, { piiPepper: PII_PEPPER });
    }
  };
  // Like production: work already queued (e.g. webhooks that just arrived) is
  // processed, then the minute ticker runs and its jobs are processed.
  await drainJobs();
  await tickJourneys(testDb(), queue, now);
  await drainJobs();
}

export async function attest(
  tenantId: string,
  userId: string,
  at: string,
  action: 'attested' | 'withdrawn' = 'attested',
) {
  await ownerQuery(
    `INSERT INTO consent_attestations (tenant_id, kind, action, statement_version, statement, actor_user_id, created_at)
     VALUES ($1, 'voice_calls_incl_ai', $2, 'v1', 'test', $3, $4)`,
    [tenantId, action, userId, at],
  );
}

export async function seedFx(
  date = '2026-11-30',
  rates: Record<string, number> = { USD: 1.05, GBP: 0.83, JPY: 160 },
) {
  for (const [c, r] of Object.entries(rates)) {
    await ownerQuery(
      `INSERT INTO fx_rates (currency, rate_date, per_eur) VALUES ($1, $2, $3) ON CONFLICT (currency, rate_date) DO UPDATE SET per_eur = EXCLUDED.per_eur`,
      [c, date, r],
    );
  }
}
