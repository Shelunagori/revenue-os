import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBossQueue } from '../src/queue/queue.js';
import { checkout, shopifyWebhook } from './fixtures/shopify.js';
import { insertShop, makeApp, ownerQuery, register, resetDb } from './helpers.js';
import { QUEUE_URL } from './db-urls.js';

describe('PII masking in logs', () => {
  it('keeps request/response details in access logs (masking must not flatten req/res)', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const app = await makeApp({ LOG_LEVEL: 'info' }, { logStream: stream });
    await app.inject({ method: 'GET', url: '/health' });
    await app.close();
    const incoming = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'incoming request');
    const done = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'request completed');
    expect(incoming.req).toMatchObject({ method: 'GET', url: '/health' });
    expect(done.res).toMatchObject({ statusCode: 200 });
  });

  it('masks phone numbers that appear in logged URLs', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const app = await makeApp({ LOG_LEVEL: 'info' }, { logStream: stream });
    await app.inject({ method: 'GET', url: '/api/v1/consent?phone=%2B4915112345678' });
    await app.inject({ method: 'GET', url: '/api/v1/consent?phone=+4915112345678' });
    await app.close();
    const out = lines.join('\n');
    expect(out).not.toMatch(/4915112345678/);
    expect(out).toContain('/api/v1/consent?phone=');
  });

  it('masks email and phone anywhere in log objects', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const app = await makeApp({ LOG_LEVEL: 'info' }, { logStream: stream });
    app.log.info(
      {
        customer: { email: 'jane@example.com', phone: '+4915112345678' },
        list: [{ email: 'bob@example.com' }],
      },
      'test',
    );
    await app.close();
    const out = lines.join('\n');
    expect(out).not.toContain('jane@example.com');
    expect(out).not.toContain('+4915112345678');
    expect(out).not.toContain('bob@example.com');
    expect(out).toContain('j***@example.com');
  });
});

describe('end to end with the real pg-boss worker', () => {
  let queue: PgBossQueue;
  beforeAll(async () => {
    await resetDb();
    queue = new PgBossQueue(QUEUE_URL, { pollingIntervalSeconds: 0.5 });
  });
  afterAll(async () => {
    await queue.stop();
  });

  it('webhook -> inbox -> pg-boss -> worker -> processed checkout', async () => {
    const app = await makeApp({ WORKER_ENABLED: 'true' }, { queue });
    const tenantId = (await register(app)).body.user.tenantId;
    await insertShop(tenantId);
    expect((await shopifyWebhook(app, 'checkouts/create', checkout())).statusCode).toBe(200);
    let status = 'pending';
    for (let i = 0; i < 40 && status !== 'processed'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = (await ownerQuery('SELECT status FROM webhook_events')).rows[0]?.status;
    }
    await app.close();
    expect(status).toBe('processed');
    expect((await ownerQuery('SELECT status FROM checkouts')).rows[0].status).toBe('open');
  }, 30_000);
});

describe('pg-boss batching', () => {
  it('works jobs in batches: one failing job does not fail (or re-run) its siblings', async () => {
    const q = new PgBossQueue(QUEUE_URL, { pollingIntervalSeconds: 0.5 });
    const seen: Record<string, number> = {};
    const name = `test.batch.${Date.now()}`;
    await q.work(name, async (data) => {
      const k = String(data.k);
      seen[k] = (seen[k] ?? 0) + 1;
      if (k === 'bad') throw new Error('boom');
    });
    for (const k of ['a', 'b', 'bad', 'c']) await q.enqueue(name, { k });
    for (let i = 0; i < 40 && !(seen.a && seen.b && seen.c && (seen.bad ?? 0) >= 2); i++)
      await new Promise((r) => setTimeout(r, 250));
    expect(seen).toMatchObject({ a: 1, b: 1, c: 1 });
    await q.stop();
    expect(seen.bad).toBeGreaterThanOrEqual(2); // retried on its own
  }, 30_000);
});
