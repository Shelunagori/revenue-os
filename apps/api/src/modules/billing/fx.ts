import { currencyExponent } from '../../lib/money.js';

/** ECB daily reference rates: https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml (free, EUR base). */
export const ECB_DAILY_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';

export function parseEcbDaily(xml: string): { date: string; rates: Record<string, number> } {
  const date = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml)?.[1];
  if (!date) throw new Error('ECB: no rate date in document');
  const rates: Record<string, number> = {};
  for (const m of xml.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g)) {
    rates[m[1]!] = Number(m[2]);
  }
  if (!Object.keys(rates).length) throw new Error('ECB: no rates in document');
  return { date, rates };
}

export async function fetchEcbDaily(fetchFn: typeof fetch = fetch) {
  const res = await fetchFn(ECB_DAILY_URL, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`ECB fetch failed: ${res.status}`);
  return parseEcbDaily(await res.text());
}

/**
 * Convert minor units between currencies using per-EUR rates (EUR = 1).
 * Cross rate = to/from. Rounded half-up to the target currency's minor unit.
 */
export function convertMinor(
  amountMinor: number,
  from: string,
  to: string,
  perEur: Record<string, number>,
) {
  if (from === to) return { amountMinor, rate: 1 };
  const rf = from === 'EUR' ? 1 : perEur[from];
  const rt = to === 'EUR' ? 1 : perEur[to];
  if (!rf) throw new Error(`no FX rate for ${from}`);
  if (!rt) throw new Error(`no FX rate for ${to}`);
  const rate = rt / rf;
  const major = amountMinor / 10 ** currencyExponent(from);
  const target = major * rate * 10 ** currencyExponent(to);
  return { amountMinor: Math.round(target + 1e-9), rate };
}
