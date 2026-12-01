import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

export function maskPhone(phone: string): string {
  if (phone.length <= 6) return '***';
  return `${phone.slice(0, 3)}*******${phone.slice(-3)}`; // fixed width hides the length
}

const EMAIL_KEYS = new Set(['email', 'contact_email', 'customer_email']);
const PHONE_KEYS = new Set(['phone', 'phone_e164', 'sms', 'contact_phone']);

/** Returns a copy with email/phone-looking fields masked, at any depth. For logs only. */
export function maskPiiDeep(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => maskPiiDeep(v, depth + 1));
  // Only plain objects are copied. Class instances (Fastify req/res, Errors, Dates,
  // Buffers) pass through untouched so pino's serializers still see them.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && EMAIL_KEYS.has(k)) out[k] = maskEmail(v);
    else if (typeof v === 'string' && PHONE_KEYS.has(k)) out[k] = maskPhone(v);
    else out[k] = maskPiiDeep(v, depth + 1);
  }
  return out;
}

export function normalizePhone(
  raw: string | null | undefined,
  defaultCountry?: string | null,
): string | null {
  if (!raw) return null;
  const p = parsePhoneNumberFromString(
    raw,
    (defaultCountry ?? undefined) as CountryCode | undefined,
  );
  return p?.isValid() ? p.number : null;
}

/** Masks phone-like digit runs (raw or URL-encoded +) inside free text such as URLs. */
export function maskPhonesInText(text: string): string {
  return text.replace(/(%2B|\+|\s)?\d[\d-]{7,}\d/gi, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 9 ? `${digits.slice(0, 2)}*******${digits.slice(-3)}` : m;
  });
}
