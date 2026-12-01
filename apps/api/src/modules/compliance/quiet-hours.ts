import { getTimezonesForCountry } from 'countries-and-timezones';
import { parsePhoneNumberFromString } from 'libphonenumber-js';

/** Contact allowed only 09:00 <= local time < 21:00 (fixed compliance rule). */
export const WINDOW_START_HOUR = 9;
export const WINDOW_END_HOUR = 21;

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(zone: string): Intl.DateTimeFormat {
  let f = fmtCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    fmtCache.set(zone, f);
  }
  return f;
}

function localParts(t: Date, zone: string) {
  const p = Object.fromEntries(
    fmt(zone)
      .formatToParts(t)
      .map((x) => [x.type, Number(x.value)]),
  ) as Record<string, number>;
  return { y: p.year!, m: p.month!, d: p.day!, h: p.hour!, min: p.minute! };
}

/** Offset (local - UTC) in ms for a zone at an instant. */
function offsetMs(t: Date, zone: string): number {
  const p = localParts(t, zone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - Math.floor(t.getTime() / 60_000) * 60_000;
}

/** Wall-clock time in a zone -> UTC instant (DST-safe outside the 1-3am gap). */
export function zonedToUtc(y: number, m: number, d: number, h: number, zone: string): Date {
  const guess = Date.UTC(y, m - 1, d, h, 0);
  let t = guess - offsetMs(new Date(guess), zone);
  const second = guess - offsetMs(new Date(t), zone);
  if (second !== t) t = second;
  return new Date(t);
}

export function isAllowedAt(t: Date, zones: string[]): boolean {
  if (zones.length === 0) return false;
  return zones.every((z) => {
    const h = localParts(t, z).h;
    return h >= WINDOW_START_HOUR && h < WINDOW_END_HOUR;
  });
}

function boundaries(t: Date, zones: string[], hour: number, days = 4): Date[] {
  const out: Date[] = [];
  for (const z of zones) {
    const p = localParts(t, z);
    for (let k = 0; k < days; k++) {
      const day = new Date(Date.UTC(p.y, p.m - 1, p.d + k));
      out.push(zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, z));
    }
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}

/**
 * Earliest instant >= t allowed in EVERY candidate zone. The intersection of
 * windows can only open at `t` itself or at some zone's local 09:00.
 */
export function nextAllowedAt(t: Date, zones: string[]): Date | null {
  if (zones.length === 0) return null;
  if (isAllowedAt(t, zones)) return t;
  return (
    boundaries(t, zones, WINDOW_START_HOUR).find((c) => c > t && isAllowedAt(c, zones)) ?? null
  );
}

/** When the current allowed window closes (first zone reaching 21:00). */
export function windowEnd(t: Date, zones: string[]): Date | null {
  if (zones.length === 0) return null;
  return boundaries(t, zones, WINDOW_END_HOUR).find((c) => c > t) ?? null;
}

// Sub-national zones for big multi-zone countries; majority zone per state.
const US: Record<string, string> = {
  AL: 'America/Chicago',
  AK: 'America/Anchorage',
  AZ: 'America/Phoenix',
  AR: 'America/Chicago',
  CA: 'America/Los_Angeles',
  CO: 'America/Denver',
  CT: 'America/New_York',
  DE: 'America/New_York',
  DC: 'America/New_York',
  FL: 'America/New_York',
  GA: 'America/New_York',
  HI: 'Pacific/Honolulu',
  ID: 'America/Boise',
  IL: 'America/Chicago',
  IN: 'America/Indiana/Indianapolis',
  IA: 'America/Chicago',
  KS: 'America/Chicago',
  KY: 'America/New_York',
  LA: 'America/Chicago',
  ME: 'America/New_York',
  MD: 'America/New_York',
  MA: 'America/New_York',
  MI: 'America/Detroit',
  MN: 'America/Chicago',
  MS: 'America/Chicago',
  MO: 'America/Chicago',
  MT: 'America/Denver',
  NE: 'America/Chicago',
  NV: 'America/Los_Angeles',
  NH: 'America/New_York',
  NJ: 'America/New_York',
  NM: 'America/Denver',
  NY: 'America/New_York',
  NC: 'America/New_York',
  ND: 'America/Chicago',
  OH: 'America/New_York',
  OK: 'America/Chicago',
  OR: 'America/Los_Angeles',
  PA: 'America/New_York',
  RI: 'America/New_York',
  SC: 'America/New_York',
  SD: 'America/Chicago',
  TN: 'America/Chicago',
  TX: 'America/Chicago',
  UT: 'America/Denver',
  VT: 'America/New_York',
  VA: 'America/New_York',
  WA: 'America/Los_Angeles',
  WV: 'America/New_York',
  WI: 'America/Chicago',
  WY: 'America/Denver',
  PR: 'America/Puerto_Rico',
};
const CA: Record<string, string> = {
  AB: 'America/Edmonton',
  BC: 'America/Vancouver',
  MB: 'America/Winnipeg',
  NB: 'America/Moncton',
  NL: 'America/St_Johns',
  NS: 'America/Halifax',
  NT: 'America/Yellowknife',
  NU: 'America/Iqaluit',
  ON: 'America/Toronto',
  PE: 'America/Halifax',
  QC: 'America/Toronto',
  SK: 'America/Regina',
  YT: 'America/Whitehorse',
};
const AU: Record<string, string> = {
  ACT: 'Australia/Sydney',
  NSW: 'Australia/Sydney',
  NT: 'Australia/Darwin',
  QLD: 'Australia/Brisbane',
  SA: 'Australia/Adelaide',
  TAS: 'Australia/Hobart',
  VIC: 'Australia/Melbourne',
  WA: 'Australia/Perth',
};
const BY_STATE: Record<string, Record<string, string>> = { US, CA, AU };

/**
 * Candidate IANA zones for a customer. The phone's country wins (that's where
 * it rings); the address state narrows multi-zone countries when it agrees.
 * Unknown -> [] -> contact is not allowed.
 */
export function candidateZones(input: {
  phoneE164?: string | null;
  countryCode?: string | null;
  province?: string | null;
}): string[] {
  const phoneCountry = input.phoneE164
    ? parsePhoneNumberFromString(input.phoneE164)?.country
    : undefined;
  const country = (phoneCountry ?? input.countryCode ?? '').toUpperCase();
  if (!country) return [];
  const addressAgrees =
    !phoneCountry || !input.countryCode || input.countryCode.toUpperCase() === phoneCountry;
  const state = input.province?.toUpperCase();
  const byState = BY_STATE[country];
  if (state && byState?.[state] && addressAgrees) return [byState[state]];
  return dedupeEquivalent(
    getTimezonesForCountry(country, { deprecated: false })?.map((z) => z.name) ?? [],
  );
}

/** Zones with identical offsets in winter and summer behave the same for our window. */
function dedupeEquivalent(zones: string[]): string[] {
  const year = new Date().getUTCFullYear();
  const jan = new Date(Date.UTC(year, 0, 15));
  const jul = new Date(Date.UTC(year, 6, 15));
  // Prefer the zone most states map to (America/New_York over America/Detroit, etc.).
  const rank = new Map<string, number>();
  for (const z of Object.values(BY_STATE).flatMap((m) => Object.values(m)))
    rank.set(z, (rank.get(z) ?? 0) + 1);
  const ordered = [...zones].sort((a, b) => (rank.get(b) ?? 0) - (rank.get(a) ?? 0));
  const seen = new Set<string>();
  return ordered.filter((z) => {
    const key = `${offsetMs(jan, z)}|${offsetMs(jul, z)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
