import { describe, expect, it } from 'vitest';

describe('test clock', () => {
  it('honours FAKE_NOW when set (used for the time-of-day matrix runs)', () => {
    const target = process.env.FAKE_NOW;
    if (!target) return;
    expect(Math.abs(Date.now() - Date.parse(target))).toBeLessThan(30 * 60_000);
    expect(Math.abs(new Date().getTime() - Date.parse(target))).toBeLessThan(30 * 60_000);
  });
});
