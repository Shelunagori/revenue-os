import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ShopifyClient } from '../src/modules/shopify/client.js';
import {
  cookieFrom,
  makeApp,
  ownerQuery,
  rawSetCookie,
  register,
  resetDb,
  SHOPIFY_API_SECRET,
} from './helpers.js';

class FakeShopify implements ShopifyClient {
  exchanges: { shop: string; code: string }[] = [];
  registrations: { shop: string; token: string; callbackUrl: string; topics: string[] }[] = [];
  scope = 'read_orders,write_orders,read_customers,write_discounts';
  failRegistration = false;
  /** topics that come back 403 with Shopify's body, like the live CHECKOUTS_CREATE failure */
  forbidden = new Set<string>();
  async createDiscountCode() {
    return { id: 'gid://x' };
  }
  async createOneTimeCharge() {
    return { id: 'gid://c', confirmationUrl: 'https://x' };
  }
  async getOneTimeCharge() {
    return { id: 'gid://c', status: 'PENDING' };
  }
  async tagOrder() {}
  async refreshToken() {
    return { accessToken: 'shpat_r', scope: this.scope };
  }
  async migrateToken() {
    return { accessToken: 'shpat_m', scope: this.scope };
  }
  async exchangeCode(shop: string, code: string) {
    this.exchanges.push({ shop, code });
    return {
      accessToken: `shpat_${code}`,
      scope: this.scope,
      expiresIn: 3600,
      refreshToken: `shprt_${code}`,
      refreshTokenExpiresIn: 7776000,
    };
  }
  async registerWebhooks(shop: string, token: string, callbackUrl: string, topics: string[]) {
    if (this.failRegistration) throw new Error('shopify down');
    this.registrations.push({ shop, token, callbackUrl, topics });
    return topics.map((topic) =>
      this.forbidden.has(topic)
        ? { topic, ok: false, error: 'HTTP 403: {"errors":"Access denied for topic"}' }
        : { topic, ok: true, error: null },
    );
  }
}

let app: FastifyInstance;
let shopify: FakeShopify;
let owner: { token: string; tenantId: string };

beforeAll(async () => {
  shopify = new FakeShopify();
  app = await makeApp({}, { shopify });
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  shopify.exchanges = [];
  shopify.registrations = [];
  shopify.scope = 'read_orders,write_orders,read_customers,write_discounts';
  shopify.failRegistration = false;
  shopify.forbidden = new Set();
  const r = await register(app);
  owner = { token: r.body.accessToken, tenantId: r.body.user.tenantId };
});

async function install(accessToken = owner.token, shop = 'acme.myshopify.com') {
  return app.inject({
    method: 'POST',
    url: '/api/v1/integrations/shopify/install',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { shop },
  });
}

function signedQuery(params: Record<string, string>, secret = SHOPIFY_API_SECRET) {
  const msg = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return { ...params, hmac: createHmac('sha256', secret).update(msg).digest('hex') };
}

async function callback(params: Record<string, string>, cookie?: string) {
  const qs = new URLSearchParams(params).toString();
  return app.inject({
    method: 'GET',
    url: `/api/v1/integrations/shopify/callback?${qs}`,
    cookies: cookie ? { shopify_oauth: cookie } : {},
  });
}

async function startInstall(shop = 'acme.myshopify.com') {
  const res = await install(owner.token, shop);
  const state = new URL(res.json().authorizeUrl).searchParams.get('state')!;
  return { state, cookie: cookieFrom(res, 'shopify_oauth')!, res };
}

const shops = () => ownerQuery('SELECT * FROM shopify_shops');

describe('POST /integrations/shopify/install', () => {
  it('returns a Shopify authorize URL and sets a SameSite=Lax state cookie', async () => {
    const { res, state, cookie } = await startInstall();
    expect(res.statusCode).toBe(200);
    const url = new URL(res.json().authorizeUrl);
    expect(url.origin).toBe('https://acme.myshopify.com');
    expect(url.pathname).toBe('/admin/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('test_client_id');
    expect(url.searchParams.get('scope')).toBe(
      'read_orders,write_orders,read_customers,write_discounts',
    );
    expect(url.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/api/v1/integrations/shopify/callback',
    );
    expect(state).toHaveLength(43);
    expect(cookie).toBe(state);
    const set = rawSetCookie(res);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);
  });

  it('rejects an invalid shop domain (400)', async () => {
    expect((await install(owner.token, 'evil.com')).statusCode).toBe(400);
  });

  it('requires auth (401)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/shopify/install',
      payload: { shop: 'a.myshopify.com' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /integrations/shopify/callback', () => {
  it('happy path: exchanges code, stores encrypted token, registers webhooks, redirects', async () => {
    const { state, cookie } = await startInstall();
    const res = await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1800000000' }),
      cookie,
    );
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('http://localhost:3000/dashboard?shopify=connected');
    const [shop] = (await shops()).rows;
    expect(shop).toMatchObject({
      tenant_id: owner.tenantId,
      shop_domain: 'acme.myshopify.com',
      webhooks_registered: true,
    });
    expect(shop.access_token_enc).toMatch(/^v1:/);
    expect(shop.access_token_enc).not.toContain('shpat_c1');
    expect(shopify.registrations[0]).toMatchObject({
      shop: 'acme.myshopify.com',
      token: 'shpat_c1',
      callbackUrl: 'https://api.test/webhooks/shopify',
    });
    expect(shopify.registrations[0]!.topics).toEqual(
      expect.arrayContaining([
        'CHECKOUTS_CREATE',
        'CHECKOUTS_UPDATE',
        'ORDERS_CREATE',
        'ORDERS_PAID',
        'APP_UNINSTALLED',
      ]),
    );
    expect(rawSetCookie(res)).toMatch(/shopify_oauth=;/);
    const audit = await ownerQuery(`SELECT * FROM audit_log WHERE action = 'shopify.installed'`);
    expect(audit.rowCount).toBe(1);
  });

  const expectError = (
    res: { statusCode: number; headers: Record<string, unknown> },
    reason: string,
  ) => {
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(
      `http://localhost:3000/dashboard?shopify=error&reason=${reason}`,
    );
  };

  it('rejects a bad HMAC', async () => {
    const { state, cookie } = await startInstall();
    const q = signedQuery(
      { code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' },
      'wrong',
    );
    expectError(await callback(q, cookie), 'invalid_hmac');
    expect((await shops()).rowCount).toBe(0);
    expect(shopify.exchanges).toHaveLength(0);
  });

  it('rejects when the state cookie is missing or different (CSRF / install hijack)', async () => {
    const { state } = await startInstall();
    const q = signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' });
    expectError(await callback(q), 'invalid_state');
    expectError(await callback(q, 'someone-elses-nonce'), 'invalid_state');
  });

  it('a state can be used only once', async () => {
    const { state, cookie } = await startInstall();
    const q = signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' });
    await callback(q, cookie);
    expectError(await callback(q, cookie), 'invalid_state');
    expect(shopify.exchanges).toHaveLength(1);
  });

  it('rejects an expired state', async () => {
    const { state, cookie } = await startInstall();
    await ownerQuery(`UPDATE shopify_oauth_states SET expires_at = now() - interval '1 second'`);
    expectError(
      await callback(
        signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' }),
        cookie,
      ),
      'invalid_state',
    );
  });

  it('rejects a callback for a different shop than the one the state was issued for', async () => {
    const { state, cookie } = await startInstall('acme.myshopify.com');
    expectError(
      await callback(
        signedQuery({ code: 'c1', shop: 'other.myshopify.com', state, timestamp: '1' }),
        cookie,
      ),
      'invalid_state',
    );
  });

  it('rejects when Shopify grants fewer scopes than required', async () => {
    shopify.scope = 'read_orders,read_customers';
    const { state, cookie } = await startInstall();
    expectError(
      await callback(
        signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' }),
        cookie,
      ),
      'insufficient_scopes',
    );
    expect((await shops()).rowCount).toBe(0);
  });

  it('a shop connected to tenant A cannot be taken over by tenant B', async () => {
    const a = await startInstall();
    await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state: a.state, timestamp: '1' }),
      a.cookie,
    );
    const b = await register(app, 'b@b.test', 'Tenant B');
    const res = await install(b.body.accessToken);
    const state = new URL(res.json().authorizeUrl).searchParams.get('state')!;
    const cb = await callback(
      signedQuery({ code: 'c2', shop: 'acme.myshopify.com', state, timestamp: '1' }),
      cookieFrom(res, 'shopify_oauth'),
    );
    expectError(cb, 'shop_taken');
    const rows = (await shops()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].tenant_id).toBe(owner.tenantId);
  });

  it('reinstall after uninstall reactivates the same tenant shop with a new token', async () => {
    const a = await startInstall();
    await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state: a.state, timestamp: '1' }),
      a.cookie,
    );
    await ownerQuery(`UPDATE shopify_shops SET uninstalled_at = now(), access_token_enc = NULL`);
    const b = await startInstall();
    await callback(
      signedQuery({ code: 'c2', shop: 'acme.myshopify.com', state: b.state, timestamp: '1' }),
      b.cookie,
    );
    const [shop] = (await shops()).rows;
    expect(shop.uninstalled_at).toBeNull();
    expect(shop.access_token_enc).toMatch(/^v1:/);
  });

  it('install still succeeds if webhook registration fails (flagged for retry)', async () => {
    shopify.failRegistration = true;
    const { state, cookie } = await startInstall();
    const res = await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' }),
      cookie,
    );
    expect(res.headers.location).toBe('http://localhost:3000/dashboard?shopify=connected');
    expect((await shops()).rows[0].webhooks_registered).toBe(false);
  });

  it('GET /integrations lists the shop without leaking the token', async () => {
    const { state, cookie } = await startInstall();
    await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' }),
      cookie,
    );
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/integrations',
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(res.json().shopify).toEqual([
      expect.objectContaining({
        shopDomain: 'acme.myshopify.com',
        webhooksRegistered: true,
        uninstalledAt: null,
      }),
    ]);
    expect(JSON.stringify(res.json())).not.toMatch(/shpat_|v1:/);
  });
});

describe('expiring offline tokens at install', () => {
  it('stores the refresh token encrypted with expiries, and a reinstall clears needs_reauth', async () => {
    const { state, cookie } = await startInstall();
    await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' }),
      cookie,
    );
    let r = (await shops()).rows[0];
    expect(r.refresh_token_enc).toMatch(/^v1:/);
    expect(r.refresh_token_enc).not.toContain('shprt_');
    expect(r.access_token_expires_at).not.toBeNull();
    expect(r.refresh_token_expires_at).not.toBeNull();
    await ownerQuery(`UPDATE shopify_shops SET needs_reauth = true`);
    const again = await startInstall();
    await callback(
      signedQuery({ code: 'c2', shop: 'acme.myshopify.com', state: again.state, timestamp: '2' }),
      again.cookie,
    );
    r = (await shops()).rows[0];
    expect(r.needs_reauth).toBe(false);
  });
});

describe('per-topic webhook setup', () => {
  const get = async () =>
    (
      await app.inject({
        method: 'GET',
        url: '/api/v1/integrations',
        headers: { authorization: `Bearer ${owner.token}` },
      })
    ).json().shopify[0];

  it('one forbidden topic does not stop the others; each topic stores its status and real error', async () => {
    shopify.forbidden = new Set(['CHECKOUTS_CREATE']);
    const { state, cookie } = await startInstall();
    await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' }),
      cookie,
    );
    const s = await get();
    expect(s.webhooksRegistered).toBe(false);
    const byTopic = Object.fromEntries(s.webhookTopics.map((t: { topic: string }) => [t.topic, t]));
    expect(byTopic.CHECKOUTS_CREATE).toMatchObject({
      ok: false,
      error: expect.stringMatching(/403.*Access denied/),
    });
    expect(byTopic.ORDERS_PAID).toMatchObject({ ok: true, error: null });
    expect(s.webhookTopics).toHaveLength(8);
  });

  it('"Retry webhook setup" re-registers and clears the flag once every topic works', async () => {
    shopify.forbidden = new Set(['CHECKOUTS_CREATE']);
    const { state, cookie } = await startInstall();
    await callback(
      signedQuery({ code: 'c1', shop: 'acme.myshopify.com', state, timestamp: '1' }),
      cookie,
    );
    shopify.forbidden = new Set();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/shopify/webhooks/retry',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { shop: 'acme.myshopify.com' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(shopify.registrations.at(-1)!.token).toBe('shpat_c1'); // decrypted token, server-side only
    const s = await get();
    expect(s.webhooksRegistered).toBe(true);
    expect(s.webhookTopics.every((t: { ok: boolean }) => t.ok)).toBe(true);
    const audit = await ownerQuery(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = 'shopify.webhooks_retried'`,
    );
    expect(audit.rows[0].n).toBe(1);
  });
});

describe('Shopify not configured', () => {
  it('install returns 503 when SHOPIFY_API_KEY/SECRET are missing', async () => {
    const bare = await makeApp({ SHOPIFY_API_KEY: '', SHOPIFY_API_SECRET: '' });
    const r = await register(bare, 'c@c.test', 'Tenant C');
    const res = await bare.inject({
      method: 'POST',
      url: '/api/v1/integrations/shopify/install',
      headers: { authorization: `Bearer ${r.body.accessToken}` },
      payload: { shop: 'acme.myshopify.com' },
    });
    await bare.close();
    expect(res.statusCode).toBe(503);
  });
});
