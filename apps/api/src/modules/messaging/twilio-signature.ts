import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * X-Twilio-Signature = base64(HMAC-SHA1(authToken, fullUrl + sorted(key+value)...)).
 * fullUrl must be exactly the public URL Twilio called (WEBHOOK_BASE_URL + path).
 */
export function verifyTwilioSignature(
  url: string,
  params: Record<string, string>,
  signature: string | undefined,
  authToken: string,
): boolean {
  if (!signature || !authToken) return false;
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join('');
  const expected = createHmac('sha1', authToken).update(data).digest();
  const got = Buffer.from(signature, 'base64');
  return got.length === expected.length && timingSafeEqual(got, expected);
}
