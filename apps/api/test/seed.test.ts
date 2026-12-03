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
  seeded = await seedPlatform(
    testDb(),
    {
      merchants: 5,
      checkouts: 900,
      seed: 7,
      now: NOW,
      piiPepper: PII_PEPPER,
      encryptionKey: ENCRYPTION_KEY,
    },
    'https://app.revenue-os.test',
  );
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
    expect(list.json().items).toHaveLength(5);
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
    ).json().items;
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
    fake.registerWebhooks = async (_s, _t, _u, topics) => {
      calls++;
      return topics.map((topic) => ({ topic, ok: true, error: null }));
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

// Seed properties: runs before the demo-isolation tests, which drive the engine over demo data.
describe('closer queue realism', () => {
  it('no closer task is left pending on a journey that already ended', async () => {
    const n = (
      await ownerQuery(`SELECT count(*)::int AS n FROM call_tasks t JOIN recovery_journeys j ON j.id = t.journey_id
      WHERE t.status IN ('pending','in_progress') AND j.status NOT IN ('scheduled','active','holdout')`)
    ).rows[0].n;
    expect(n).toBe(0);
  });
});

describe('demo isolation guarantees', () => {
  it('creation layer: the app stores only simulated sends/calls for a demo tenant (DB trigger disabled), even with simulated mode off and Twilio configured', async () => {
    const { TwilioSmsProvider } = await import('../src/modules/messaging/providers.js');
    const { TwilioVoiceProvider } = await import('../src/modules/voice/providers.js');
    const { testJourneyDeps, RecordingQueue, runJourneys } = await import('./helpers.js');
    // Rows that exist before the drive. Not a time bound: the engine stamps created_at with the
    // injected clock (fixed NOW + h), so a wall-clock bound silently matched nothing after
    // 2026-12-02 and the test stopped exercising anything.
    const existing = async (t: string) =>
      (
        await ownerQuery(`SELECT id FROM ${t} WHERE tenant_id = $1`, [seeded.demoTenantId])
      ).rows.map((r) => r.id as string);
    const beforeMsgs = await existing('outbound_messages');
    const beforeCalls = await existing('calls');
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
    // Prove the application layer on its own: with the DB backstop off, a regression
    // would store 'twilio' rows silently instead of failing.
    await ownerQuery(
      `ALTER TABLE outbound_messages DISABLE TRIGGER outbound_messages_demo_simulated`,
    );
    await ownerQuery(`ALTER TABLE calls DISABLE TRIGGER calls_demo_simulated`);
    await ownerQuery(`UPDATE tenant_settings SET simulated_mode = false WHERE tenant_id = $1`, [
      seeded.demoTenantId,
    ]);
    try {
      // drive the live engine over the seeded in-flight journeys for the next 3 days
      const q = new RecordingQueue();
      for (let h = 1; h <= 72; h += 1)
        await runJourneys(q, new Date(NOW.getTime() + h * 3_600_000), deps);
    } finally {
      await ownerQuery(`UPDATE tenant_settings SET simulated_mode = true WHERE tenant_id = $1`, [
        seeded.demoTenantId,
      ]);
      await ownerQuery(
        `ALTER TABLE outbound_messages ENABLE TRIGGER outbound_messages_demo_simulated`,
      );
      await ownerQuery(`ALTER TABLE calls ENABLE TRIGGER calls_demo_simulated`);
    }
    expect(sms).toEqual([]);
    expect(calls).toEqual([]);
    const created = async (t: string, before: string[]) =>
      (
        await ownerQuery(
          `SELECT provider, count(*)::int AS n FROM ${t} WHERE tenant_id = $1 AND NOT (id = ANY($2::uuid[])) GROUP BY provider`,
          [seeded.demoTenantId, before],
        )
      ).rows as { provider: string; n: number }[];
    const live = await created('outbound_messages', beforeMsgs);
    const liveCalls = await created('calls', beforeCalls);
    // the drive must really create sends and calls, or the guard is untested
    expect(live.reduce((a, r) => a + r.n, 0)).toBeGreaterThan(0);
    expect(liveCalls.reduce((a, r) => a + r.n, 0)).toBeGreaterThan(0);
    expect(liveCalls.every((r) => r.provider === 'simulated')).toBe(true);
    expect(live.every((r) => r.provider === 'simulated')).toBe(true);
    for (const t of ['outbound_messages', 'calls'])
      expect(
        (
          await ownerQuery(
            `SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1 AND provider = 'twilio'`,
            [seeded.demoTenantId],
          )
        ).rows[0].n,
      ).toBe(0);
  }, 120_000);

  it('DB layer: Postgres refuses to store a twilio message or call for a demo tenant (insert or update, as app_user or owner); real tenants are unaffected', async () => {
    const { appClient } = await import('./helpers.js');
    const tid = seeded.demoTenantId;
    const asApp = async (q: string, params: unknown[]) => {
      const c = appClient();
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tid]);
        return await c.query(q, params);
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        await c.end();
      }
    };
    const msgSql = `INSERT INTO outbound_messages (tenant_id, step, to_e164, body, provider) VALUES ($1, 'manual', '+13055550123', 'x', $2) RETURNING id`;
    await expect(asApp(msgSql, [tid, 'twilio'])).rejects.toThrow(/demo_tenant_real_provider/);
    await expect(ownerQuery(msgSql, [tid, 'twilio'])).rejects.toThrow(/demo_tenant_real_provider/);
    const ok = (await ownerQuery(msgSql, [tid, 'simulated'])).rows[0].id;
    await expect(
      ownerQuery(`UPDATE outbound_messages SET provider = 'twilio' WHERE id = $1`, [ok]),
    ).rejects.toThrow(/demo_tenant_real_provider/);
    await ownerQuery(`DELETE FROM outbound_messages WHERE id = $1`, [ok]);

    const task = (
      await ownerQuery(
        `SELECT id, journey_id, to_e164 FROM call_tasks WHERE tenant_id = $1 LIMIT 1`,
        [tid],
      )
    ).rows[0];
    const callSql = `INSERT INTO calls (tenant_id, call_task_id, journey_id, mode, provider, to_e164) VALUES ($1, $2, $3, 'ai', $4, $5) RETURNING id`;
    await expect(
      ownerQuery(callSql, [tid, task.id, task.journey_id, 'twilio', task.to_e164]),
    ).rejects.toThrow(/demo_tenant_real_provider/);
    const okCall = (
      await ownerQuery(callSql, [tid, task.id, task.journey_id, 'simulated', task.to_e164])
    ).rows[0].id;
    await expect(
      ownerQuery(`UPDATE calls SET provider = 'twilio' WHERE id = $1`, [okCall]),
    ).rejects.toThrow(/demo_tenant_real_provider/);
    await ownerQuery(`DELETE FROM calls WHERE id = $1`, [okCall]);

    // control: a non-demo tenant may store a twilio row
    const real = (await ownerQuery(`SELECT id FROM tenants WHERE NOT is_demo LIMIT 1`)).rows[0];
    if (real) {
      const r = (await ownerQuery(msgSql, [real.id, 'twilio'])).rows[0].id;
      await ownerQuery(`DELETE FROM outbound_messages WHERE id = $1`, [r]);
    }
  });

  it('send-time layer: a twilio message queued before the tenant became a demo is rewritten to simulated before any gate, inside or outside quiet hours', async () => {
    const { TwilioSmsProvider } = await import('../src/modules/messaging/providers.js');
    const { testJourneyDeps } = await import('./helpers.js');
    const { sendMessage } = await import('../src/modules/messaging/send.js');
    const sms: unknown[] = [];
    class TS extends TwilioSmsProvider {
      override async send(m: { to: string; body: string }) {
        sms.push(m);
        return { providerMessageId: 'SMreal' };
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
    });
    const tid = seeded.demoTenantId;
    const phone = '+13055550123';
    // Simulate the only way such a row can exist: stored while the tenant was not a demo.
    await ownerQuery(`UPDATE tenants SET is_demo = false WHERE id = $1`, [tid]);
    const id = await (async () => {
      try {
        await ownerQuery(
          `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, $2, 'sms', 'granted', 'manual', $3)`,
          [tid, phone, NOW],
        );
        return (
          await ownerQuery(
            `INSERT INTO outbound_messages (tenant_id, step, to_e164, body, provider) VALUES ($1, 'manual', $2, 'x', 'twilio') RETURNING id`,
            [tid, phone],
          )
        ).rows[0].id as string;
      } finally {
        await ownerQuery(`UPDATE tenants SET is_demo = true WHERE id = $1`, [tid]);
      }
    })();
    const row = async () =>
      (await ownerQuery(`SELECT provider, status FROM outbound_messages WHERE id = $1`, [id]))
        .rows[0];

    // 1) 08:00Z = 03:00 in Miami: quiet hours defer it, but it is already simulated.
    await sendMessage(
      testDb(),
      deps,
      { tenantId: tid, messageId: id },
      new Date('2026-12-02T08:00:00Z'),
    );
    expect(await row()).toEqual({ provider: 'simulated', status: 'queued' });
    // 2) 20:00Z is inside 09:00-21:00 in every US zone: it goes out, simulated.
    await sendMessage(
      testDb(),
      deps,
      { tenantId: tid, messageId: id },
      new Date('2026-12-02T20:00:00Z'),
    );
    expect(await row()).toEqual({ provider: 'simulated', status: 'delivered' });
    expect(sms).toEqual([]);
  });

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
    expect(list.items.map((m: { tenantId: string }) => m.tenantId)).not.toContain(realId);
    expect(list.items.every((m: { isDemo: boolean }) => m.isDemo)).toBe(true);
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
    expect(all.items.map((m: { tenantId: string }) => m.tenantId)).toContain(realId);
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

describe('demo store story (UI review)', () => {
  it('the demo store recovers more this week than last week, whatever the reset time (incl. DST days)', async () => {
    const g = await import('../src/seed/generator.js');
    for (const iso of [
      '2026-12-02T03:00:00Z',
      '2026-12-02T20:30:00Z',
      '2027-03-14T07:30:00Z',
      '2027-11-07T06:30:00Z',
    ]) {
      const o = {
        ...g.DEFAULT_SEED,
        now: new Date(iso),
        piiPepper: PII_PEPPER,
        encryptionKey: ENCRYPTION_KEY,
      };
      const m = g.merchantSpecs(o)[0]!;
      const rows = g.simulateDemoMerchant(m, o, 'https://api.test');
      expect(g.weeklyRecovered(rows, o.now, 0), iso).toBeGreaterThan(
        g.weeklyRecovered(rows, o.now, 1),
      );
    }
  }, 120_000);

  it('the demo store bills the documented default fee (15%)', async () => {
    const g = await import('../src/seed/generator.js');
    const o = { ...g.DEFAULT_SEED, now: NOW, piiPepper: PII_PEPPER, encryptionKey: ENCRYPTION_KEY };
    expect(g.merchantSpecs(o)[0]!.feeBps).toBe(1500);
    expect(
      (
        await ownerQuery(
          `SELECT DISTINCT c.fee_bps FROM credits c JOIN users u ON u.tenant_id = c.tenant_id WHERE u.email = 'demo@revenue-os.dev' AND c.fee_bps IS NOT NULL`,
        )
      ).rows,
    ).toEqual([{ fee_bps: 1500 }]);
  });
});

describe('overview funnel reads in order (UI review)', () => {
  it('splits bought orders by their strongest evidence, and bought-via-link never exceeds clicked', async () => {
    const m = (
      await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } })
    ).json();
    const f = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/overview',
        headers: { authorization: `Bearer ${m.accessToken}` },
      })
    ).json().funnel;
    expect(f.viaLink + f.viaCode + f.viaCall).toBe(f.recovered);
    expect(f.viaLink).toBeLessThanOrEqual(f.clicked);
    expect(f.clicked).toBeLessThanOrEqual(f.contacted);
    expect(f.contacted).toBeLessThanOrEqual(f.journeys);
    expect(f.viaLink).toBeGreaterThan(0);
  });
});

describe('lists show the shopper, not contact data (UI review)', () => {
  it('journeys, calls and closer tasks carry a first name and cart contents', async () => {
    const m = (
      await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } })
    ).json();
    const get = async (url: string) =>
      (
        await app.inject({
          method: 'GET',
          url,
          headers: { authorization: `Bearer ${m.accessToken}` },
        })
      ).json();
    const { items: journeys } = await get('/api/v1/journeys?limit=25&range=30d');
    const { calls } = await get('/api/v1/calls');
    const { items: tasks } = await get('/api/v1/human-queue');
    for (const s of [...journeys, ...calls, ...tasks].map((x) => x.shopper)) {
      expect(s.firstName).toMatch(/^[A-Z][a-z]+$/);
      expect(s.itemCount).toBeGreaterThan(0);
      expect(s.items.length).toBeGreaterThan(0);
      expect(s.timeZone).toMatch(/^(America|Pacific)\/[A-Za-z_]+/); // the zone quiet hours checks
      expect(JSON.stringify(s)).not.toMatch(/\+\d{6,}|@/); // no phone or email
    }
    expect(journeys.length && calls.length && tasks.length).toBeTruthy();
  });
});

describe('seed products fit the store (UI review round 2)', () => {
  it('every store sells products from its own category, never generated names like "Refill Pack Bike"', async () => {
    const g = await import('../src/seed/generator.js');
    const o = { ...g.DEFAULT_SEED, now: NOW, piiPepper: PII_PEPPER, encryptionKey: ENCRYPTION_KEY };
    expect(g.catalogFor('Brickell Bike Supply').map(([t]) => t)).toEqual(
      expect.arrayContaining(['Helmet', 'Front & Rear Lights', 'U\u2011Lock', 'Road Bike']),
    );
    const titles = new Set(
      (
        await ownerQuery(`SELECT DISTINCT li->>'title' AS t FROM checkouts c, jsonb_array_elements(c.line_items) li
          JOIN tenants tn ON true WHERE tn.id = c.tenant_id AND tn.name = 'Brickell Bike Supply'`)
      ).rows.map((r) => r.t as string),
    );
    const bike = new Set(g.catalogFor('Brickell Bike Supply').map(([t]) => t));
    expect(titles.size).toBeGreaterThan(3);
    for (const t of titles) expect(bike.has(t), t).toBe(true);
    // the old generator glued a generic word to a store word ("Refill Pack Bike")
    const OLD =
      /^(Classic|Everyday|Signature|Limited Edition|Starter Kit|Gift Set|Refill Pack) \S+$/;
    for (const m of g.merchantSpecs(o))
      for (const [t] of g.catalogFor(m.name)) expect(t, m.name).not.toMatch(OLD);
  });
});

describe('UI review round 3: realistic demo size, story and names', () => {
  it('the demo store is ~1.5-2x an average store (revenue and carts) and still up week over week', async () => {
    const g = await import('../src/seed/generator.js');
    for (const iso of ['2026-12-01T19:40:00Z', '2027-03-14T07:30:00Z']) {
      const o = {
        ...g.DEFAULT_SEED,
        now: new Date(iso),
        piiPepper: PII_PEPPER,
        encryptionKey: ENCRYPTION_KEY,
      };
      const specs = g.merchantSpecs(o);
      const month = (rows: Parameters<typeof g.weeklyRecovered>[0]) =>
        [0, 1, 2, 3].reduce((s, w) => s + g.weeklyRecovered(rows, o.now, w), 0);
      const demo = g.simulateDemoMerchant(specs[0]!, o, 'https://api.test');
      const others = specs.slice(1).map((m) => g.simulateMerchant(m, o, 'https://api.test'));
      const avgRev = others.reduce((s, r) => s + month(r), 0) / others.length;
      const avgCarts = others.reduce((s, r) => s + r.checkouts.length, 0) / others.length;
      const rev = month(demo) / avgRev;
      const carts = demo.checkouts.length / avgCarts;
      expect(rev, `${iso} revenue ratio`).toBeGreaterThan(1.3);
      expect(rev, `${iso} revenue ratio`).toBeLessThan(2.3);
      expect(carts, `${iso} carts ratio`).toBeGreaterThan(1.3);
      expect(carts, `${iso} carts ratio`).toBeLessThan(2);
      expect(g.weeklyRecovered(demo, o.now, 0)).toBeGreaterThan(g.weeklyRecovered(demo, o.now, 1));
      // the closer queue is never empty in the demo (the e2e "claim" test relies on it)
      expect(
        demo.tasks.filter((t) => t.target === 'human' && t.status === 'pending').length,
      ).toBeGreaterThanOrEqual(2);
    }
  }, 300_000);

  it('product names use non-breaking hyphens ("U‑Lock" never wraps) and bikes are rare', async () => {
    const g = await import('../src/seed/generator.js');
    for (const m of g.merchantSpecs(g.DEFAULT_SEED))
      for (const [t] of g.catalogFor(m.name)) expect(t, t).not.toContain('-');
    const bike = g.catalogFor('Brickell Bike Supply');
    expect(bike.map(([t]) => t)).toContain('U‑Lock');
    const total = bike.reduce((s, p) => s + (p[3] ?? 1), 0);
    const bikes = bike.filter(([t]) => / Bike$/.test(t)).reduce((s, p) => s + (p[3] ?? 1), 0);
    expect(bikes / total).toBeLessThan(0.05);
  });

  it('the journeys list says what reached the shopper (texts, human clicks, calls)', async () => {
    const m = (
      await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } })
    ).json();
    const { items: journeys } = (
      await app.inject({
        method: 'GET',
        url: '/api/v1/journeys?status=recovered&limit=50&range=30d',
        headers: { authorization: `Bearer ${m.accessToken}` },
      })
    ).json();
    expect(journeys.length).toBeGreaterThan(0);
    for (const j of journeys) {
      expect(j.contacts).toEqual({
        texts: expect.any(Number),
        clicks: expect.any(Number),
        calls: expect.any(Number),
      });
    }
    expect(journeys.some((j: { contacts: { texts: number } }) => j.contacts.texts > 0)).toBe(true);
  });
});
