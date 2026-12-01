import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { seedPlatform, verifySeed, type SeedResult } from '../src/seed/generator.js';
import { ENCRYPTION_KEY, makeApp, ownerQuery, PII_PEPPER, resetDb, testDb } from './helpers.js';

const NOW = new Date('2026-12-01T18:00:00Z');
let app: FastifyInstance;
let seeded: SeedResult;

const counts = async (tenantId: string) =>
  (
    await ownerQuery(
      `SELECT (SELECT count(*) FROM checkouts WHERE tenant_id = $1)::int AS checkouts,
              (SELECT count(*) FROM recovery_journeys WHERE tenant_id = $1)::int AS journeys,
              (SELECT count(*) FROM outbound_messages WHERE tenant_id = $1)::int AS sms,
              (SELECT count(*) FROM calls WHERE tenant_id = $1)::int AS calls,
              (SELECT count(*) FROM credits WHERE tenant_id = $1 AND status = 'credited')::int AS credited,
              (SELECT count(*) FROM journal_entries WHERE tenant_id = $1)::int AS entries,
              (SELECT balance_minor FROM ledger_accounts WHERE tenant_id = $1 AND kind = 'merchant_wallet')::bigint AS wallet`,
      [tenantId],
    )
  ).rows[0];

beforeAll(async () => {
  await resetDb();
  seeded = await seedPlatform(testDb(), {
    merchants: 5,
    checkouts: 900,
    seed: 7,
    now: NOW,
    piiPepper: PII_PEPPER,
    encryptionKey: ENCRYPTION_KEY,
  });
  app = await makeApp({}, { clock: () => NOW });
}, 120_000);
afterAll(async () => {
  await app.close();
});

describe('seed: realistic, US-focused, current', () => {
  it('creates ~80% US merchants (USD, US zones), the rest UK/EU/CA', async () => {
    const t = (await ownerQuery(`SELECT name, is_demo FROM tenants ORDER BY name`)).rows;
    expect(t).toHaveLength(5);
    expect(t.every((x) => x.is_demo)).toBe(true);
    expect(seeded.merchants.filter((m) => m.country === 'US')).toHaveLength(4);
    const ccy = (await ownerQuery(`SELECT DISTINCT currency FROM checkouts`)).rows
      .map((r) => r.currency)
      .sort();
    expect(ccy).toContain('USD');
  });

  it('all dates are relative to now: last 60 days, some journeys still in flight', async () => {
    const r = (
      await ownerQuery(
        `SELECT min(source_created_at) AS lo, max(source_created_at) AS hi FROM checkouts`,
      )
    ).rows[0];
    expect(new Date(r.hi).getTime()).toBeLessThanOrEqual(NOW.getTime());
    expect(NOW.getTime() - new Date(r.lo).getTime()).toBeLessThanOrEqual(61 * 86_400_000);
    const live = (
      await ownerQuery(
        `SELECT count(*)::int AS n FROM recovery_journeys WHERE status IN ('scheduled','active','holdout') AND next_step_at > $1`,
        [NOW],
      )
    ).rows[0].n;
    expect(live).toBeGreaterThan(0);
  });

  it('has all credit reasons, calls with transcripts, human tasks, refunds, top-ups, bot clicks', async () => {
    const reasons = (
      await ownerQuery(
        `SELECT DISTINCT unnest(reasons) AS r FROM credits WHERE status = 'credited'`,
      )
    ).rows
      .map((r) => r.r)
      .sort();
    expect(reasons).toEqual(['answered_call', 'discount_code', 'link_click']);
    const n = (
      await ownerQuery(`SELECT
      (SELECT count(*) FROM call_turns)::int AS turns,
      (SELECT count(*) FROM call_tasks WHERE target = 'human')::int AS human,
      (SELECT count(*) FROM refunds WHERE outcome = 'reversed')::int AS refunds,
      (SELECT count(*) FROM topups WHERE status = 'active')::int AS topups,
      (SELECT count(*) FROM link_clicks WHERE is_bot)::int AS bots,
      (SELECT count(*) FROM credits WHERE status = 'not_credited')::int AS notcredited`)
    ).rows[0];
    for (const [k, v] of Object.entries(n)) expect(v, k).toBeGreaterThan(0);
  });

  it('every invariant holds (ledger, holdout, consent, quiet hours, evidence, 72h window)', async () => {
    const v = await verifySeed(
      testDb(),
      seeded.merchants.map((m) => m.tenantId),
      NOW,
      PII_PEPPER,
    );
    expect(v.failures).toEqual([]);
    expect(v.stats.holdoutShare).toBeGreaterThan(0.06);
    expect(v.stats.holdoutShare).toBeLessThan(0.14);
    expect(v.stats.treatedRate).toBeGreaterThan(v.stats.holdoutRate);
  });
});

describe('one-click demo + demo guard', () => {
  it('logs in as merchant (owner of the demo store) and as operator (platform_admin) without a password', async () => {
    const m = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/demo',
      payload: { as: 'merchant' },
    });
    expect(m.statusCode).toBe(200);
    expect(m.json().user).toMatchObject({
      role: 'owner',
      tenantId: seeded.demoTenantId,
      isDemo: true,
    });
    const o = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/demo',
      payload: { as: 'operator' },
    });
    expect(o.json().user).toMatchObject({ role: 'platform_admin', tenantId: null, isDemo: true });
  });

  it('demo accounts cannot change destructive settings (403), but can explore and simulate', async () => {
    const m = (
      await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } })
    ).json();
    const h = { authorization: `Bearer ${m.accessToken}` };
    for (const [method, url, payload] of [
      ['PUT', '/api/v1/settings/journey', { holdoutPercent: 0 }],
      ['PUT', '/api/v1/settings/billing', { feePercent: 1 }],
      ['POST', '/api/v1/settings/voice-attestation', { accept: false, statementVersion: 'v1' }],
      ['POST', '/api/v1/integrations/shopify/install', { shop: 'x.myshopify.com' }],
    ] as const) {
      const r = await app.inject({ method, url, headers: h, payload });
      expect(r.statusCode, url).toBe(403);
      expect(r.json().error.message).toMatch(/demo/i);
    }
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/overview', headers: h })).statusCode,
    ).toBe(200);
  });

  it('is disabled when DEMO_LOGIN_ENABLED=false', async () => {
    const off = await makeApp({ DEMO_LOGIN_ENABLED: 'false' });
    const r = await off.inject({
      method: 'POST',
      url: '/api/v1/auth/demo',
      payload: { as: 'merchant' },
    });
    await off.close();
    expect(r.statusCode).toBe(404);
  });
});

describe('operator views + reset demo', () => {
  const operator = async () =>
    `Bearer ${(await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'operator' } })).json().accessToken}`;

  it('aggregates across merchants and read-only drill-down, each with a reason and an audit row', async () => {
    const h = { authorization: await operator() };
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/platform/merchants', headers: h }))
        .statusCode,
    ).toBe(400);
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/merchants?reason=weekly%20review',
      headers: h,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().merchants).toHaveLength(5);
    expect(list.json().totals.recoveredRevenueMinor).toBeGreaterThan(0);
    const d = await app.inject({
      method: 'GET',
      url: `/api/v1/platform/merchants/${seeded.demoTenantId}?reason=support%20ticket%2042`,
      headers: h,
    });
    expect(d.statusCode).toBe(200);
    expect(d.json()).toMatchObject({ tenant: { id: seeded.demoTenantId } });
    expect(JSON.stringify(d.json())).not.toMatch(/\+1\d{10}|@example\.com/); // no customer PII in drill-down
    const audit = (
      await ownerQuery(
        `SELECT action FROM audit_log WHERE action IN ('platform.merchants.overview','platform.merchant.detail')`,
      )
    ).rows;
    expect(audit).toHaveLength(2);
  });

  it('merchants cannot use operator endpoints', async () => {
    const m = (
      await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } })
    ).json();
    const r = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/merchants?reason=sneaky%20peek',
      headers: { authorization: `Bearer ${m.accessToken}` },
    });
    expect(r.statusCode).toBe(403);
  });

  it('reset demo restores the demo store to its seeded state (deterministic), audited', async () => {
    const before = await counts(seeded.demoTenantId);
    // the visitor "messes up" the demo
    await ownerQuery(`UPDATE recovery_journeys SET status = 'expired' WHERE tenant_id = $1`, [
      seeded.demoTenantId,
    ]);
    const h = { authorization: await operator() };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/platform/demo/reset',
          headers: h,
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/platform/demo/reset',
      headers: h,
      payload: { reason: 'demo cleanup' },
    });
    expect(r.statusCode).toBe(200);
    expect(await counts(seeded.demoTenantId)).toEqual(before);
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM audit_log WHERE action = 'platform.demo.reset'`,
        )
      ).rows[0].n,
    ).toBe(1);
    const v = await verifySeed(testDb(), [seeded.demoTenantId], NOW, PII_PEPPER);
    expect(v.failures).toEqual([]);
    // the demo login still works after reset (same users)
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } }))
        .statusCode,
    ).toBe(200);
  }, 60_000);
});

describe('ops helpers folded in from pending', () => {
  it('replays a failed webhook event (owner/admin; demo merchant allowed, audited)', async () => {
    const m = (
      await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } })
    ).json();
    const h = { authorization: `Bearer ${m.accessToken}` };
    const failed = (
      await app.inject({ method: 'GET', url: '/api/v1/ingestion/events?status=failed', headers: h })
    ).json().events;
    expect(failed.length).toBeGreaterThan(0);
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/ingestion/events/${failed[0].id}/replay`,
      headers: h,
    });
    expect(r.statusCode).toBe(202);
    expect(
      (
        await ownerQuery(`SELECT status, attempts FROM webhook_events WHERE id = $1`, [
          failed[0].id,
        ])
      ).rows[0],
    ).toEqual({ status: 'pending', attempts: 0 });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/ingestion/events/${failed[0].id}/replay`,
          headers: h,
        })
      ).statusCode,
    ).toBe(404);
  });

  it('retries webhook registration for shops that failed at install', async () => {
    const { encrypt } = await import('../src/lib/crypto.js');
    const { retryWebhookRegistration } = await import('../src/modules/shopify/retry.js');
    const { FakeShopifyClient, testJourneyDeps } = await import('./helpers.js');
    await ownerQuery(
      `UPDATE shopify_shops SET webhooks_registered = false, access_token_enc = $1 WHERE tenant_id = $2`,
      [encrypt('shpat_x', ENCRYPTION_KEY), seeded.demoTenantId],
    );
    const fake = new FakeShopifyClient();
    let calls = 0;
    fake.registerWebhooks = async () => {
      calls++;
    };
    expect(await retryWebhookRegistration(testDb(), testJourneyDeps({ shopify: fake }))).toBe(1);
    expect(calls).toBe(1);
    expect(
      (
        await ownerQuery(`SELECT webhooks_registered FROM shopify_shops WHERE tenant_id = $1`, [
          seeded.demoTenantId,
        ])
      ).rows[0].webhooks_registered,
    ).toBe(true);
    await ownerQuery(`UPDATE shopify_shops SET access_token_enc = NULL WHERE tenant_id = $1`, [
      seeded.demoTenantId,
    ]);
  });
});

describe('demo isolation guarantees', () => {
  it('a demo tenant never uses Twilio (SMS, calls, call SMS, bridge, send-time), even with simulated mode off and Twilio configured', async () => {
    const { TwilioSmsProvider } = await import('../src/modules/messaging/providers.js');
    const { TwilioVoiceProvider } = await import('../src/modules/voice/providers.js');
    const { testJourneyDeps, RecordingQueue, runJourneys } = await import('./helpers.js');
    const { sendMessage } = await import('../src/modules/messaging/send.js');
    const sms: unknown[] = [];
    const calls: unknown[] = [];
    class TS extends TwilioSmsProvider {
      override async send(m: { to: string; body: string }) {
        sms.push(m);
        return { providerMessageId: 'SMreal' };
      }
    }
    class TV extends TwilioVoiceProvider {
      override async placeCall(p: { to: string }) {
        calls.push(p);
        return { callSid: 'CAreal' };
      }
    }
    const base = testJourneyDeps();
    const deps = testJourneyDeps({
      env: {
        ...base.env,
        TWILIO_ACCOUNT_SID: 'AC',
        TWILIO_AUTH_TOKEN: 't',
        TWILIO_FROM_NUMBER: '+15005550006',
        SIMULATED_MODE_FORCE: false,
      },
      twilio: new TS('AC', 't', '+1'),
      voice: { simulated: base.voice.simulated, twilio: new TV('AC', 't', '+1') },
    });
    await ownerQuery(`UPDATE tenant_settings SET simulated_mode = false WHERE tenant_id = $1`, [
      seeded.demoTenantId,
    ]);
    // drive the live engine over the seeded in-flight journeys for the next 3 days
    const q = new RecordingQueue();
    for (let h = 1; h <= 72; h += 1)
      await runJourneys(q, new Date(NOW.getTime() + h * 3_600_000), deps);
    // a message somehow stored as twilio for the demo tenant is still sent simulated
    const { rows } = await ownerQuery(
      `INSERT INTO outbound_messages (tenant_id, step, to_e164, body, provider) VALUES ($1, 'manual', '+13055550123', 'x', 'twilio') RETURNING id`,
      [seeded.demoTenantId],
    );
    await ownerQuery(
      `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, '+13055550123', 'sms', 'granted', 'manual', $2)`,
      [seeded.demoTenantId, NOW],
    );
    await sendMessage(
      testDb(),
      deps,
      { tenantId: seeded.demoTenantId, messageId: rows[0].id },
      new Date('2026-12-02T15:00:00Z'),
    );
    expect(sms).toEqual([]);
    expect(calls).toEqual([]);
    const live = (
      await ownerQuery(
        `SELECT provider, count(*)::int AS n FROM outbound_messages WHERE tenant_id = $1 AND created_at > $2 GROUP BY provider`,
        [seeded.demoTenantId, NOW],
      )
    ).rows;
    expect(live.every((r) => r.provider === 'simulated')).toBe(true);
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM calls WHERE tenant_id = $1 AND provider = 'twilio'`,
          [seeded.demoTenantId],
        )
      ).rows[0].n,
    ).toBe(0);
    await ownerQuery(`UPDATE tenant_settings SET simulated_mode = true WHERE tenant_id = $1`, [
      seeded.demoTenantId,
    ]);
  }, 120_000);

  it('the demo operator only ever sees demo merchants, never real tenants', async () => {
    const { register } = await import('./helpers.js');
    const real = await register(app, 'real.owner@store.test', 'Real Store Inc', { topup: false });
    const realId = real.body.user.tenantId;
    const h = {
      authorization: `Bearer ${(await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'operator' } })).json().accessToken}`,
    };
    const list = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/platform/merchants?reason=weekly%20review',
        headers: h,
      })
    ).json();
    expect(list.merchants.map((m: { tenantId: string }) => m.tenantId)).not.toContain(realId);
    expect(list.merchants.every((m: { isDemo: boolean }) => m.isDemo)).toBe(true);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/platform/merchants/${realId}?reason=support%20ticket`,
          headers: h,
        })
      ).statusCode,
    ).toBe(404);
    const legacy = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/platform/tenants?reason=support%20ticket',
        headers: h,
      })
    ).json();
    expect(legacy.tenants.map((t: { id: string }) => t.id)).not.toContain(realId);
    // a real (non-demo) platform admin still sees everyone
    const { insertPlatformAdmin } = await import('./helpers.js');
    const admin = await insertPlatformAdmin('real.ops@revenue-os.dev');
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: admin.email, password: admin.password },
    });
    const all = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/platform/merchants?reason=weekly%20review',
        headers: { authorization: `Bearer ${login.json().accessToken}` },
      })
    ).json();
    expect(all.merchants.map((m: { tenantId: string }) => m.tenantId)).toContain(realId);
  });

  it('"Reset demo" is rate-limited (3 per 10 minutes)', async () => {
    const fresh = await makeApp({}, { clock: () => NOW });
    const tok = (
      await fresh.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'operator' } })
    ).json().accessToken;
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) {
      codes.push(
        (
          await fresh.inject({
            method: 'POST',
            url: '/api/v1/platform/demo/reset',
            headers: { authorization: `Bearer ${tok}` },
            payload: { reason: 'too short?' },
          })
        ).statusCode,
      );
    }
    await fresh.close();
    expect(codes.slice(0, 3).every((c) => c !== 429)).toBe(true);
    expect(codes[3]).toBe(429);
  }, 60_000);
});
