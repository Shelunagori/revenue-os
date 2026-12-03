/** Deterministic safety rules applied around the model (ADR-0025). */

const OPT_OUT =
  /\b(stop calling|don'?t (ever )?call|do not call|never call|remove me|take me off|unsubscribe|opt me out)\b/i;
const HUMAN =
  /\b(real person|human|agent|representative|operator|someone (else|real)|talk to a person|speak to a person|speak to someone)\b/i;

export function detectSpokenIntent(text: string): 'opt_out' | 'human' | null {
  if (OPT_OUT.test(text)) return 'opt_out';
  if (HUMAN.test(text)) return 'human';
  return null;
}

// 13-19 digits, optionally separated by spaces/dashes: card numbers. Never stored, never sent to the model.
const CARD = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
export const CARD_MASK = '[card number removed]';

export function maskCardNumbers(text: string): string {
  return text.replace(CARD, CARD_MASK);
}

export const MAX_REPLY_CHARS = 400;

/**
 * Post-filter for model output: strip URLs (links only go out by SMS, through the
 * consent-gated outbox), refuse any discount other than the configured one, cap length.
 * Returns null when the reply is unsafe.
 */
export function sanitizeReply(reply: string, discountPercent: number): string | null {
  let r = reply
    .replace(/https?:\/\/\S+|www\.\S+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const percents = [...r.matchAll(/(\d{1,3})\s*(%|percent)/gi)].map((m) => Number(m[1]));
  if (percents.some((p) => p !== discountPercent)) return null;
  if (r.length > MAX_REPLY_CHARS) r = `${r.slice(0, MAX_REPLY_CHARS - 1).replace(/\s+\S*$/, '')}…`;
  return r.length ? r : null;
}

const EMAIL_SPOKEN = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const PHONE_SPOKEN = /\+?\d[\d\s().-]{7,}\d/g;

/** The model never needs contact details: replace emails and phone-like digit runs. */
export function maskContactDetails(text: string): string {
  return text
    .replace(EMAIL_SPOKEN, '[email]')
    .replace(PHONE_SPOKEN, (m) => (m.replace(/\D/g, '').length >= 7 ? '[phone]' : m));
}
