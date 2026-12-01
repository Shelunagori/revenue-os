import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { appClient, makeApp, ownerQuery, register, resetDb } from './helpers.js';

const TABLES = [
  'tenant_settings',
  'consent_events',
  'recovery_journeys',
  'journey_events',
  'outbound_messages',
  'inbound_messages',
  'call_tasks',
  'discount_codes',
];

let app: FastifyInstance;
let a: string;
let b: string;
beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await resetDb();
  a = (await register(app, 'a@a.test', 'Tenant A')).body.user.tenantId;
  b = (await register(app, 'b@b.test', 'Tenant B')).body.user.tenantId;
  for (const t of [a, b]) {
    await ownerQuery(`INSERT INTO tenant_settings (tenant_id) VALUES ($1)`, [t]);
    await ownerQuery(
      `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, '+4915112345678', 'sms', 'granted', 'manual', now())`,
      [t],
    );
    const c = await ownerQuery(
      `INSERT INTO checkouts (tenant_id, source, external_id, status) VALUES ($1, 'generic', 'k', 'open') RETURNING id`,
      [t],
    );
    const j = await ownerQuery(
      `INSERT INTO recovery_journeys (tenant_id, checkout_id, is_holdout, holdout_bucket, started_at, expires_at) VALUES ($1, $2, false, 1, now(), now() + interval '1 day') RETURNING id`,
      [t, c.rows[0].id],
    );
    const jid = j.rows[0].id;
    await ownerQuery(
      `INSERT INTO journey_events (tenant_id, journey_id, type) VALUES ($1, $2, 'created')`,
      [t, jid],
    );
    await ownerQuery(
      `INSERT INTO outbound_messages (tenant_id, journey_id, step, to_e164, body, provider) VALUES ($1, $2, 'sms1', '+4915112345678', 'x', 'simulated')`,
      [t, jid],
    );
    await ownerQuery(
      `INSERT INTO inbound_messages (tenant_id, provider, provider_message_id, from_e164, body, intent) VALUES ($1, 'simulated', 'm', '+4915112345678', 'hi', 'other')`,
      [t],
    );
    await ownerQuery(
      `INSERT INTO call_tasks (tenant_id, journey_id, target, reason, to_e164, not_before, not_after) VALUES ($1, $2, 'ai', 'r', '+4915112345678', now(), now())`,
      [t, jid],
    );
    await ownerQuery(
      `INSERT INTO discount_codes (tenant_id, journey_id, code, percent, provider, expires_at) VALUES ($1, $2, 'BACK10-AAAAAA', 10, 'local', now())`,
      [t, jid],
    );
  }
});

async function asTenant(tenantId: string | null, q: string, params: unknown[] = []) {
  const c = appClient();
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId ?? '']);
    return await c.query(q, params);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.end();
  }
}

describe('RLS on Phase 3 tables', () => {
  for (const t of TABLES) {
    it(`${t}: isolated per tenant, empty without context`, async () => {
      const rows = (await asTenant(a, `SELECT tenant_id FROM ${t}`)).rows;
      expect(rows.length).toBe(1);
      expect(rows[0].tenant_id).toBe(a);
      expect((await asTenant(null, `SELECT 1 FROM ${t}`)).rowCount).toBe(0);
    });
  }

  it('tenant A cannot write consent for tenant B', async () => {
    await expect(
      asTenant(
        a,
        `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, '+4915112345678', 'sms', 'granted', 'manual', now())`,
        [b],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('consent_events and journey_events cannot be updated or deleted by app_user', async () => {
    for (const t of ['consent_events', 'journey_events']) {
      await expect(asTenant(a, `UPDATE ${t} SET tenant_id = tenant_id`), t).rejects.toThrow(
        /permission denied/,
      );
      await expect(asTenant(a, `DELETE FROM ${t}`), t).rejects.toThrow(/permission denied/);
    }
  });

  it('queue_user cannot read Phase 3 tables', async () => {
    const { QUEUE_URL } = await import('./db-urls.js');
    const pg = (await import('pg')).default;
    const q = new pg.Client({ connectionString: QUEUE_URL });
    await q.connect();
    for (const t of TABLES)
      await expect(q.query(`SELECT 1 FROM public.${t}`), t).rejects.toThrow(/permission denied/);
    await q.end();
  });
});

describe('RLS on Phase 4 tables', () => {
  it('calls and call_turns are tenant-isolated; app_user cannot edit transcripts', async () => {
    for (const t of [a, b]) {
      const task = await ownerQuery(`SELECT id, journey_id FROM call_tasks WHERE tenant_id = $1`, [
        t,
      ]);
      const c = await ownerQuery(
        `INSERT INTO calls (tenant_id, call_task_id, journey_id, mode, provider, to_e164) VALUES ($1, $2, $3, 'ai', 'simulated', '+4915112345678') RETURNING id`,
        [t, task.rows[0].id, task.rows[0].journey_id],
      );
      await ownerQuery(
        `INSERT INTO call_turns (tenant_id, call_id, seq, speaker, text) VALUES ($1, $2, 1, 'agent', 'hi')`,
        [t, c.rows[0].id],
      );
    }
    for (const t of ['calls', 'call_turns']) {
      const rows = (await asTenant(a, `SELECT tenant_id FROM ${t}`)).rows;
      expect(rows.map((r) => r.tenant_id)).toEqual([a]);
    }
    await expect(asTenant(a, `UPDATE call_turns SET text = 'x'`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(asTenant(a, `DELETE FROM call_turns`)).rejects.toThrow(/permission denied/);
  });
});

describe('RLS on Phase 5 (billing) tables', () => {
  it('ledger, credits, links, refunds and top-ups are tenant-isolated; queue_user and other tenants see nothing', async () => {
    const tables = ['ledger_accounts', 'journal_entries', 'journal_postings', 'topups'];
    for (const t of tables) {
      const own = (await asTenant(a, `SELECT tenant_id FROM ${t}`)).rows;
      expect(own.length, t).toBeGreaterThan(0); // register() funds each tenant through the real top-up path
      expect(new Set(own.map((r) => r.tenant_id)), t).toEqual(new Set([a]));
      expect((await asTenant(null, `SELECT 1 FROM ${t}`)).rowCount, t).toBe(0);
    }
    for (const t of ['tracked_links', 'link_clicks', 'credits', 'refunds']) {
      expect((await asTenant(null, `SELECT 1 FROM ${t}`)).rowCount, t).toBe(0);
    }
    const { QUEUE_URL } = await import('./db-urls.js');
    const pg = (await import('pg')).default;
    const q = new pg.Client({ connectionString: QUEUE_URL });
    await q.connect();
    for (const t of [...tables, 'credits', 'fx_rates'])
      await expect(q.query(`SELECT 1 FROM public.${t}`), t).rejects.toThrow(/permission denied/);
    await q.end();
  });

  it('tenant A cannot post into tenant B accounts', async () => {
    const bWallet = (
      await ownerQuery(
        `SELECT id FROM ledger_accounts WHERE tenant_id = $1 AND kind = 'merchant_wallet'`,
        [b],
      )
    ).rows[0].id;
    await expect(
      asTenant(
        a,
        `WITH e AS (INSERT INTO journal_entries (tenant_id, kind, idempotency_key, description) VALUES ($1, 'fee', 'steal', 'x') RETURNING id)
         INSERT INTO journal_postings (entry_id, tenant_id, account_id, amount_minor, currency) SELECT id, $1, $2, 100, 'USD' FROM e`,
        [a, bWallet],
      ),
    ).rejects.toThrow(/tenant mismatch|row-level security|violates foreign key/);
  });
});
