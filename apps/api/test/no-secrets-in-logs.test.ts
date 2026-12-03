import { Writable } from 'node:stream';
import { beforeAll, describe, expect, it } from 'vitest';
import { safeError } from '../src/modules/ingestion/processor.js';
import { safeShopifyError } from '../src/modules/shopify/client.js';
import { buildApp } from '../src/app.js';
import { makeApp, RecordingQueue, register, resetDb, testEnv } from './helpers.js';

const EMAIL = 'jane.doe@example.com';
const PHONE = '+4915112345678';
// built at runtime: a fixture must never contain a real-format secret literal
const SHOP_TOKEN = ['shpat', '0123456789abcdef'.repeat(2)].join('_');
const PASSWORD = 'correct-horse-9';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { lines, stream };
}

describe('tokens and PII never appear in logs or stored errors', () => {
  beforeAll(async () => {
    await resetDb();
  });

  it('a full auth session (register, refresh, authorized call) logs no token, cookie, password or email', async () => {
    const { lines, stream } = capture();
    const app = await makeApp({ LOG_LEVEL: 'trace' }, { logStream: stream });
    const reg = await register(app, EMAIL);
    const access = reg.body.accessToken as string;
    const refreshToken = /rt=([^;]+)/.exec(String(reg.res.headers['set-cookie']))?.[1];
    expect(refreshToken).toBeTruthy();
    const ref = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: `rt=${refreshToken}` },
    });
    expect(ref.statusCode).toBe(200);
    await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${access}` },
    });
    await app.close();
    const out = lines.join('\n');
    expect(out.length).toBeGreaterThan(0);
    expect(out).not.toContain(access);
    expect(out).not.toContain(refreshToken!);
    expect(out).not.toContain(ref.json().accessToken);
    expect(out).not.toContain(PASSWORD);
    expect(out).not.toContain(EMAIL);
  });

  it('an unexpected 500 whose message holds an email, phone and Shopify token is logged masked, and the response hides it', async () => {
    const { lines, stream } = capture();
    const app2 = await buildApp(testEnv({ LOG_LEVEL: 'info' }), {
      queue: new RecordingQueue(),
      logStream: stream,
    });
    app2.get('/__boom', async () => {
      throw new Error(`upstream failed for ${EMAIL} ${PHONE} using ${SHOP_TOKEN}`);
    });
    await app2.ready();
    const res = await app2.inject({ method: 'GET', url: '/__boom' });
    await app2.close();
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain(EMAIL);
    const out = lines.join('\n');
    expect(out).toContain('unhandled error');
    expect(out).not.toContain(EMAIL);
    expect(out).not.toContain(PHONE);
    expect(out).not.toContain(SHOP_TOKEN);
  });

  it('stored error text (inbox last_error, Shopify errors) never keeps an email, phone or token', () => {
    const e = new Error(`bad customer ${EMAIL} / ${PHONE} token ${SHOP_TOKEN}`);
    const inbox = safeError(e);
    expect(inbox).not.toContain(EMAIL);
    expect(inbox).not.toContain(PHONE);
    expect(inbox).not.toContain(SHOP_TOKEN);
    const shop = safeShopifyError(e.message);
    expect(shop).not.toContain(EMAIL);
    expect(shop).not.toContain(PHONE);
    expect(shop).not.toContain(SHOP_TOKEN);
  });
});
