import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBossQueue } from '../src/queue/queue.js';
import { checkout, shopifyWebhook } from './fixtures/shopify.js';
import { insertShop, makeApp, ownerQuery, register, resetDb } from './helpers.js';
import { QUEUE_URL } from './db-urls.js';

describe('PII masking in logs', () => {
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
