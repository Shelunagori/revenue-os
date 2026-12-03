import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { decrypt, encrypt } from '../src/lib/crypto.js';
import {
  HttpShopifyClient,
  ShopifyTokenError,
  type ShopifyTokens,
} from '../src/modules/shopify/client.js';
import {
  migrateLegacyTokens,
  REFRESH_SKEW_MS,
  ShopReauthError,
  shopAccessToken,
} from '../src/modules/shopify/tokens.js';
import {
  appClient,
  FakeShopifyClient,
  makeApp,
  ownerQuery,
  register,
  resetDb,
  testDb,
  testEnv,
  testJourneyDeps,
} from './helpers.js';

/* ------------------------------ client contract ----------------------------- */

type Call = { url: string; init: RequestInit };
function fakeFetch(responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TOKENS = {
  access_token: 'shpat_new',
  scope: 'read_orders',
  expires_in: 3600,
  refresh_token: 'shprt_new',
  refresh_token_expires_in: 7776000,
};
const form = (c: Call) => Object.fromEntries(new URLSearchParams(String(c.init.body)));

describe('HttpShopifyClient expiring offline tokens (contract)', () => {
  it('code exchange asks for an expiring token (expiring=1) and returns the refresh fields', async () => {
    const f = fakeFetch([json(TOKENS)]);
    const t = await new HttpShopifyClient('key', 'secret', '2026-10', f.fn).exchangeCode(
      'a.myshopify.com',
      'code1',
    );
    expect(JSON.parse(String(f.calls[0]!.init.body))).toMatchObject({
      code: 'code1',
      expiring: '1',
    });
    expect(t).toEqual({
      accessToken: 'shpat_new',
      scope: 'read_orders',
      expiresIn: 3600,
      refreshToken: 'shprt_new',
      refreshTokenExpiresIn: 7776000,
    });
  });

  it('refresh posts a form-encoded refresh_token grant to /admin/oauth/access_token', async () => {
    const f = fakeFetch([json(TOKENS)]);
    const t = await new HttpShopifyClient('key', 'secret', 'v', f.fn).refreshToken(
      'a.myshopify.com',
      'shprt_old',
    );
    expect(f.calls[0]!.url).toBe('https://a.myshopify.com/admin/oauth/access_token');
    expect((f.calls[0]!.init.headers as Record<string, string>)['content-type']).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(form(f.calls[0]!)).toEqual({
      client_id: 'key',
      client_secret: 'secret',
      grant_type: 'refresh_token',
      refresh_token: 'shprt_old',
    });
    expect(t.refreshToken).toBe('shprt_new');
  });

  it('401 means re-authenticate; 429, 5xx and network errors are transient; no token in the message', async () => {
    const c = (r: Response | Error) =>
      new HttpShopifyClient('k', 's', 'v', fakeFetch([r]).fn).refreshToken(
        'a.myshopify.com',
        'shprt_SECRET',
      );
    const kinds: [Response | Error, string][] = [
      [json({ error: 'invalid_request' }, 401), 'reauth'],
      [json({ error: 'invalid_grant' }, 400), 'reauth'],
      [json({}, 429), 'transient'],
      [json({}, 503), 'transient'],
      [new Error('socket hang up'), 'transient'],
    ];
    for (const [r, kind] of kinds) {
      const err = await c(r).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ShopifyTokenError);
      expect((err as ShopifyTokenError).kind).toBe(kind);
      expect(String((err as Error).message)).not.toContain('shprt_SECRET');
    }
  });

  it('migration exchanges a legacy token for an expiring one (token-exchange grant)', async () => {
    const f = fakeFetch([json(TOKENS)]);
    await new HttpShopifyClient('key', 'secret', 'v', f.fn).migrateToken(
      'a.myshopify.com',
      'shpat_legacy',
    );
    expect(form(f.calls[0]!)).toEqual({
      client_id: 'key',
      client_secret: 'secret',
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'shpat_legacy',
      subject_token_type: 'urn:shopify:params:oauth:token-type:offline-access-token',
      requested_token_type: 'urn:shopify:params:oauth:token-type:offline-access-token',
      expiring: '1',
    });
  });
});

/* ------------------------------ token helper (DB) ---------------------------- */

const NOW = new Date('2026-12-03T12:00:00Z');
const KEY = testEnv().ENCRYPTION_KEY;
const SHOP = 'acme.myshopify.com';
let app: FastifyInstance;
let tenantId: string;
let ownerToken: string;

class TokenFake extends FakeShopifyClient {
  refreshes: string[] = [];
  migrations: string[] = [];
  refreshResult: ShopifyTokens | ShopifyTokenError = {
    accessToken: 'shpat_rotated',
    scope: 'read_orders',
    expiresIn: 3600,
    refreshToken: 'shprt_rotated',
    refreshTokenExpiresIn: 7776000,
  };
  delayMs = 0;
  override async refreshToken(_shop: string, refreshToken: string) {
    this.refreshes.push(refreshToken);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.refreshResult instanceof Error) throw this.refreshResult;
    return this.refreshResult;
  }
  override async migrateToken(_shop: string, token: string) {
    this.migrations.push(token);
    return {
      ...(this.refreshResult as ShopifyTokens),
      accessToken: 'shpat_migrated',
      refreshToken: 'shprt_migrated',
    };
  }
}

async function seedShop(o: { expiresAt: Date | null; refresh?: string | null; reauth?: boolean }) {
  await ownerQuery(
    `INSERT INTO shopify_shops (tenant_id, shop_domain, access_token_enc, refresh_token_enc,
       access_token_expires_at, refresh_token_expires_at, needs_reauth, scopes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'read_orders')`,
    [
      tenantId,
      SHOP,
      encrypt('shpat_current', KEY),
      o.refresh === null ? null : encrypt(o.refresh ?? 'shprt_current', KEY),
      o.expiresAt,
      o.expiresAt ? new Date(NOW.getTime() + 80 * 86_400_000) : null,
      o.reauth ?? false,
    ],
  );
}
const row = async () =>
  (await ownerQuery(`SELECT * FROM shopify_shops WHERE shop_domain = $1`, [SHOP])).rows[0];
const get = (fake: TokenFake, now = NOW) =>
  shopAccessToken(testDb(), testJourneyDeps({ shopify: fake }), { tenantId, shop: SHOP }, now);

beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  const r = await register(app);
  tenantId = r.body.user.tenantId;
  ownerToken = r.body.accessToken;
});

describe('shopAccessToken', () => {
  it('returns the stored token without calling Shopify while it is fresh', async () => {
    await seedShop({ expiresAt: new Date(NOW.getTime() + 30 * 60_000) });
    const fake = new TokenFake();
    expect(await get(fake)).toEqual({ shop: SHOP, token: 'shpat_current' });
    expect(fake.refreshes).toEqual([]);
  });

  it('refreshes inside the skew window and stores both rotated tokens encrypted', async () => {
    await seedShop({ expiresAt: new Date(NOW.getTime() + REFRESH_SKEW_MS - 1000) });
    const fake = new TokenFake();
    expect((await get(fake))!.token).toBe('shpat_rotated');
    expect(fake.refreshes).toEqual(['shprt_current']);
    const r = await row();
    expect(r.access_token_enc).not.toContain('shpat_');
    expect(r.refresh_token_enc).not.toContain('shprt_');
    expect(decrypt(r.access_token_enc, KEY)).toBe('shpat_rotated');
    expect(decrypt(r.refresh_token_enc, KEY)).toBe('shprt_rotated');
    expect(new Date(r.access_token_expires_at).getTime()).toBe(NOW.getTime() + 3600_000);
    expect(new Date(r.refresh_token_expires_at).getTime()).toBe(NOW.getTime() + 7776000_000);
  });

  it('per-shop lock: concurrent callers trigger exactly one refresh and all get the new token', async () => {
    await seedShop({ expiresAt: new Date(NOW.getTime() - 1000) });
    const fake = new TokenFake();
    fake.delayMs = 150;
    const got = await Promise.all([get(fake), get(fake), get(fake)]);
    expect(fake.refreshes).toHaveLength(1);
    expect(got.map((g) => g!.token)).toEqual(['shpat_rotated', 'shpat_rotated', 'shpat_rotated']);
  });

  it('401 on refresh flags needs_reauth; later calls fail fast without calling Shopify; Integrations shows it', async () => {
    await seedShop({ expiresAt: new Date(NOW.getTime() - 1000) });
    const fake = new TokenFake();
    fake.refreshResult = new ShopifyTokenError('reauth', 401, 'invalid_request');
    await expect(get(fake)).rejects.toBeInstanceOf(ShopReauthError);
    expect((await row()).needs_reauth).toBe(true);
    await expect(get(fake)).rejects.toBeInstanceOf(ShopReauthError);
    expect(fake.refreshes).toHaveLength(1);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/integrations',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(res.json().shopify[0].needsReauth).toBe(true);
    expect(res.body).not.toMatch(/shpat_|shprt_|v1:/);
  });

  it('429/5xx keep the old refresh token: still-valid access token is used, an expired one throws', async () => {
    await seedShop({ expiresAt: new Date(NOW.getTime() + 60_000) }); // inside skew, not expired
    const fake = new TokenFake();
    fake.refreshResult = new ShopifyTokenError('transient', 503, 'unavailable');
    expect((await get(fake))!.token).toBe('shpat_current');
    let r = await row();
    expect(decrypt(r.refresh_token_enc, KEY)).toBe('shprt_current');
    expect(r.needs_reauth).toBe(false);
    // once the access token has really expired, a transient failure surfaces (retry later)
    await expect(get(fake, new Date(NOW.getTime() + 120_000))).rejects.toBeInstanceOf(
      ShopifyTokenError,
    );
    r = await row();
    expect(decrypt(r.refresh_token_enc, KEY)).toBe('shprt_current');
    expect(r.needs_reauth).toBe(false);
  });

  it('a legacy (non-expiring) token is returned as is', async () => {
    await seedShop({ expiresAt: null, refresh: null });
    const fake = new TokenFake();
    expect((await get(fake))!.token).toBe('shpat_current');
    expect(fake.refreshes).toEqual([]);
  });

  it('no shop / uninstalled shop -> null', async () => {
    const fake = new TokenFake();
    expect(
      await shopAccessToken(testDb(), testJourneyDeps({ shopify: fake }), { tenantId }, NOW),
    ).toBeNull();
  });
});

describe('migrateLegacyTokens (future installs)', () => {
  it('exchanges legacy tokens atomically and skips shops that already expire', async () => {
    await seedShop({ expiresAt: null, refresh: null });
    const fake = new TokenFake();
    expect(await migrateLegacyTokens(testDb(), testJourneyDeps({ shopify: fake }), NOW)).toBe(1);
    expect(fake.migrations).toEqual(['shpat_current']);
    const r = await row();
    expect(decrypt(r.access_token_enc, KEY)).toBe('shpat_migrated');
    expect(decrypt(r.refresh_token_enc, KEY)).toBe('shprt_migrated');
    expect(r.access_token_expires_at).not.toBeNull();
    expect(await migrateLegacyTokens(testDb(), testJourneyDeps({ shopify: fake }), NOW)).toBe(0);
    expect(fake.migrations).toHaveLength(1);
  });

  it('a failed exchange leaves the shop untouched', async () => {
    await seedShop({ expiresAt: null, refresh: null });
    const fake = new TokenFake();
    fake.migrateToken = async () => {
      throw new ShopifyTokenError('transient', 503, 'unavailable');
    };
    expect(await migrateLegacyTokens(testDb(), testJourneyDeps({ shopify: fake }), NOW)).toBe(0);
    const r = await row();
    expect(decrypt(r.access_token_enc, KEY)).toBe('shpat_current');
    expect(r.refresh_token_enc).toBeNull();
  });
});

describe('RLS on the new token columns', () => {
  it('tenant A can neither read nor overwrite tenant B refresh token / reauth flag', async () => {
    await seedShop({ expiresAt: new Date(NOW.getTime() + 3600_000) });
    const other = await register(app, 'b@b.test', 'Tenant B');
    const c = appClient();
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [other.body.user.tenantId]);
      const read = await c.query(
        `SELECT refresh_token_enc, needs_reauth FROM shopify_shops WHERE shop_domain = $1`,
        [SHOP],
      );
      expect(read.rowCount).toBe(0);
      const upd = await c.query(
        `UPDATE shopify_shops SET refresh_token_enc = 'x', needs_reauth = true WHERE shop_domain = $1`,
        [SHOP],
      );
      expect(upd.rowCount).toBe(0);
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    const r = await row();
    expect(decrypt(r.refresh_token_enc, KEY)).toBe('shprt_current');
    expect(r.needs_reauth).toBe(false);
  });
});

describe('every Shopify call goes through shopAccessToken', () => {
  it('no module outside shopify/tokens.ts decrypts the access or refresh token', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith(join('shopify', 'tokens.ts'))) {
          if (/decrypt\([^)]*(access_token_enc|refresh_token_enc)/.test(readFileSync(p, 'utf8')))
            offenders.push(p);
        }
      }
    };
    walk(fileURLToPath(new URL('../src', import.meta.url)));
    expect(offenders).toEqual([]);
  });
});
