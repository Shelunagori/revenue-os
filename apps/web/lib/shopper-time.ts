/**
 * Shopper-facing times are shown in the SHOPPER's zone ("9:00 AM their time"), the
 * same zone the quiet-hours gate checks. We use "their": we never know a shopper's gender.
 */
export const WINDOW_START = 9;
export const WINDOW_END = 21; // contact allowed in [09:00, 21:00) local

const hourIn = (t: number, tz: string) =>
  Number(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(t),
  );

function fmt(t: number, tz: string | null, withDay: boolean, timeOverride?: string) {
  const opts: Intl.DateTimeFormatOptions = {
    ...(tz ? { timeZone: tz } : {}),
    ...(withDay ? { month: 'short', day: 'numeric' } : {}),
    ...(timeOverride ? {} : { hour: 'numeric', minute: '2-digit' }),
  };
  const s = new Intl.DateTimeFormat('en-US', opts).format(t);
  const out = timeOverride ? (withDay ? `${s}, ${timeOverride}` : timeOverride) : s;
  return tz ? `${out} their time` : out;
}

/** When something happened, in the shopper's local time. */
export function shopperTime(iso: string, tz: string | null, withDay = true) {
  return fmt(Date.parse(iso), tz, withDay);
}

/**
 * When we will contact them. A planned step that falls at night is held by the
 * quiet-hours gate until 9:00 AM their time, so that is what we show: this label
 * can never show a contact time outside 09:00-21:00.
 */
export function contactTime(iso: string, tz: string | null, withDay = true) {
  let t = Date.parse(iso);
  if (!tz) return fmt(t, null, withDay);
  const h = hourIn(t, tz);
  if (h >= WINDOW_START && h < WINDOW_END) return fmt(t, tz, withDay);
  // walk forward hour by hour to the next 9 o'clock local (DST-safe, at most ~13 steps)
  for (let i = 0; i < 30 && hourIn(t, tz) !== WINDOW_START; i++) t += 3_600_000;
  return fmt(t, tz, withDay, '9:00 AM');
}

/** True while it is 09:00-21:00 for the shopper right now. */
export function windowOpen(tz: string | null, now = Date.now()) {
  if (!tz) return true;
  const h = hourIn(now, tz);
  return h >= WINDOW_START && h < WINDOW_END;
}
