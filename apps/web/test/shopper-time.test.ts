import { describe, expect, it } from 'vitest';
import { contactTime, shopperTime, windowOpen } from '../lib/shopper-time';

const NY = 'America/New_York';
const hourOf = (label: string) => {
  const m = /(\d{1,2}):(\d{2}) (AM|PM) their time$/.exec(label)!;
  return (Number(m[1]) % 12) + (m[3] === 'PM' ? 12 : 0);
};

describe('shopper-local contact times', () => {
  it('shows times in the shopper zone with a "their time" label', () => {
    expect(shopperTime('2026-12-01T19:30:00Z', NY)).toBe('Dec 1, 2:30 PM their time');
  });

  it('a step planned at 1:02 AM their time is shown as 9:00 AM their time (held by quiet hours)', () => {
    expect(contactTime('2026-12-02T06:02:00Z', NY)).toBe('Dec 2, 9:00 AM their time');
  });

  it('a step planned after 9 PM moves to 9:00 AM the next day', () => {
    expect(contactTime('2026-12-02T02:30:00Z', NY)).toBe('Dec 2, 9:00 AM their time'); // 21:30 Dec 1
  });

  it('never shows a contact time outside 09:00-21:00, every 15 minutes over a week incl. a DST change', () => {
    for (const tz of [NY, 'America/Los_Angeles', 'Pacific/Honolulu', 'Europe/Berlin']) {
      const start = Date.parse('2027-03-12T00:00:00Z'); // US DST starts 2027-03-14
      for (let t = start; t < start + 7 * 86_400_000; t += 15 * 60_000) {
        const h = hourOf(contactTime(new Date(t).toISOString(), tz));
        expect(h, `${tz} ${new Date(t).toISOString()}`).toBeGreaterThanOrEqual(9);
        expect(h).toBeLessThan(21);
      }
    }
  });

  it('knows whether the call window is open right now', () => {
    expect(windowOpen(NY, Date.parse('2026-12-01T15:00:00Z'))).toBe(true); // 10 AM
    expect(windowOpen(NY, Date.parse('2026-12-02T03:00:00Z'))).toBe(false); // 10 PM
  });
});
