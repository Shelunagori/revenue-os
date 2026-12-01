import { createHmac, timingSafeEqual } from 'node:crypto';

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** X-Shopify-Hmac-Sha256: base64(HMAC-SHA256(app client secret, raw body)). */
export function verifyShopifyWebhook(
  rawBody: Buffer,
  header: string | undefined,
  appSecret: string,
): boolean {
  if (!header) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return safeEqual(expected, Buffer.from(header, 'base64'));
}

/** OAuth redirects: hex HMAC over the sorted query string without `hmac` (and legacy `signature`). */
export function verifyShopifyOAuthQuery(
  query: Record<string, string | undefined>,
  appSecret: string,
): boolean {
  const hmac = query.hmac;
  if (!hmac || !/^[0-9a-f]{64}$/i.test(hmac)) return false;
  const message = Object.keys(query)
    .filter((k) => k !== 'hmac' && k !== 'signature' && query[k] !== undefined)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join('&');
  const expected = createHmac('sha256', appSecret).update(message).digest();
  return safeEqual(expected, Buffer.from(hmac, 'hex'));
}

export const GENERIC_TOLERANCE_SEC = 300;

export function signGeneric(rawBody: Buffer, secret: string, timestamp: number): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  return `v1=${mac}`;
}

export function verifyGenericSignature(
  rawBody: Buffer,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): 'ok' | 'stale' | 'bad_signature' {
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > GENERIC_TOLERANCE_SEC) return 'stale';
  if (!signatureHeader?.startsWith('v1=')) return 'bad_signature';
  const expected = Buffer.from(signGeneric(rawBody, secret, ts));
  return safeEqual(expected, Buffer.from(signatureHeader)) ? 'ok' : 'bad_signature';
}
