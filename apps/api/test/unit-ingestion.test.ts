import { createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt } from '../src/lib/crypto.js';
import { toMinorUnits } from '../src/lib/money.js';
import { maskEmail, maskPhone, maskPiiDeep, normalizePhone } from '../src/lib/pii.js';
import {
  signGeneric,
  verifyGenericSignature,
  verifyShopifyOAuthQuery,
  verifyShopifyWebhook,
} from '../src/modules/ingestion/signatures.js';

const KEY = randomBytes(32).toString('base64');

describe('crypto (AES-256-GCM)', () => {
  it('round-trips', () => {
    expect(decrypt(encrypt('shpat_secret', KEY), KEY)).toBe('shpat_secret');
  });
  it('uses a fresh IV each time', () => {
    expect(encrypt('x', KEY)).not.toBe(encrypt('x', KEY));
  });
  it('detects tampering', () => {
    const c = encrypt('x', KEY);
    const parts = c.split(':');
    parts[3] = Buffer.from('tampered').toString('base64');
    expect(() => decrypt(parts.join(':'), KEY)).toThrow();
  });
  it('fails with the wrong key', () => {
    expect(() => decrypt(encrypt('x', KEY), randomBytes(32).toString('base64'))).toThrow();
  });
  it('rejects keys that are not 32 bytes', () => {
    expect(() => encrypt('x', randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('money', () => {
  it('converts decimal strings without float error', () => {
    expect(toMinorUnits('19.99', 'EUR')).toBe(1999);
    expect(toMinorUnits('0.10', 'USD')).toBe(10);
    expect(toMinorUnits('1234567.89', 'USD')).toBe(123456789);
    expect(toMinorUnits('5', 'EUR')).toBe(500);
  });
  it('respects zero-decimal and three-decimal currencies', () => {
    expect(toMinorUnits('1500', 'JPY')).toBe(1500);
    expect(toMinorUnits('1.234', 'KWD')).toBe(1234);
  });
  it('rejects garbage and excess precision', () => {
    expect(() => toMinorUnits('abc', 'EUR')).toThrow();
    expect(() => toMinorUnits('1.999', 'EUR')).toThrow();
    expect(() => toMinorUnits('-1.00', 'EUR')).toThrow();
  });
});

describe('PII', () => {
  it('masks email and phone', () => {
    expect(maskEmail('john.doe@example.com')).toBe('j***@example.com');
    expect(maskPhone('+4915112345678')).toBe('+49*******678');
  });
  it('deep-masks nested objects and arrays without mutating input', () => {
    const input = {
      a: { email: 'x@y.com', phone: '+12025550123', nested: [{ email: 'q@w.com' }] },
      ok: 1,
    };
    const out = maskPiiDeep(input) as typeof input;
    expect(out.a.email).toBe('x***@y.com');
    expect(out.a.phone).toBe('+12*******123');
    expect(out.a.nested[0]!.email).toBe('q***@w.com');
    expect(input.a.email).toBe('x@y.com');
  });
  it('normalizes phones to E.164 using a default country', () => {
    expect(normalizePhone('015112345678', 'DE')).toBe('+4915112345678');
    expect(normalizePhone('+1 (202) 555-0123')).toBe('+12025550123');
    expect(normalizePhone('not a phone')).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });
});

describe('signatures', () => {
  const secret = 'shpss_app_secret';
  it('verifies Shopify webhook HMAC (base64 over raw body)', () => {
    const body = Buffer.from('{"id":1}');
    const sig = createHmac('sha256', secret).update(body).digest('base64');
    expect(verifyShopifyWebhook(body, sig, secret)).toBe(true);
    expect(verifyShopifyWebhook(Buffer.from('{"id":2}'), sig, secret)).toBe(false);
    expect(verifyShopifyWebhook(body, undefined, secret)).toBe(false);
    expect(verifyShopifyWebhook(body, 'short', secret)).toBe(false);
  });

  it('verifies Shopify OAuth query HMAC (sorted params, hex, hmac excluded)', () => {
    const params: Record<string, string> = {
      shop: 'a.myshopify.com',
      code: 'abc',
      state: 'n1',
      timestamp: '1700000000',
    };
    const msg = Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join('&');
    const hmac = createHmac('sha256', secret).update(msg).digest('hex');
    expect(verifyShopifyOAuthQuery({ ...params, hmac }, secret)).toBe(true);
    expect(verifyShopifyOAuthQuery({ ...params, code: 'evil', hmac }, secret)).toBe(false);
    expect(verifyShopifyOAuthQuery(params, secret)).toBe(false);
  });

  it('verifies generic signatures with a timestamp window', () => {
    const now = 1_800_000_000;
    const body = Buffer.from('{"id":"evt"}');
    const sig = signGeneric(body, 'gsecret', now);
    expect(verifyGenericSignature(body, String(now), sig, 'gsecret', now + 10)).toBe('ok');
    expect(verifyGenericSignature(body, String(now), sig, 'other', now)).toBe('bad_signature');
    expect(verifyGenericSignature(body, String(now), sig, 'gsecret', now + 301)).toBe('stale');
    expect(verifyGenericSignature(body, String(now), sig, 'gsecret', now - 301)).toBe('stale');
    expect(verifyGenericSignature(body, 'nan', sig, 'gsecret', now)).toBe('stale');
    expect(
      verifyGenericSignature(Buffer.from('{"id":"x"}'), String(now), sig, 'gsecret', now),
    ).toBe('bad_signature');
    expect(verifyGenericSignature(body, String(now), undefined, 'gsecret', now)).toBe(
      'bad_signature',
    );
  });
});
