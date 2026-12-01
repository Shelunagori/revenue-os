import { describe, expect, it } from 'vitest';
import { holdoutBucket } from '../src/modules/journeys/holdout.js';
import { classifyInbound } from '../src/modules/compliance/keywords.js';
import {
  candidateZones,
  isAllowedAt,
  nextAllowedAt,
  windowEnd,
} from '../src/modules/compliance/quiet-hours.js';

const at = (iso: string) => new Date(iso);

describe('quiet hours: 09:00-21:00 customer local time', () => {
  it('single zone: boundaries are [09:00, 21:00)', () => {
    const z = ['Europe/Berlin']; // CET = UTC+1 in December
    expect(isAllowedAt(at('2026-12-01T07:59:00Z'), z)).toBe(false); // 08:59
    expect(isAllowedAt(at('2026-12-01T08:00:00Z'), z)).toBe(true); // 09:00
    expect(isAllowedAt(at('2026-12-01T19:59:00Z'), z)).toBe(true); // 20:59
    expect(isAllowedAt(at('2026-12-01T20:00:00Z'), z)).toBe(false); // 21:00
  });

  it('nextAllowedAt returns now when allowed, else the next local 09:00', () => {
    const z = ['Europe/Berlin'];
    expect(nextAllowedAt(at('2026-12-01T12:00:00Z'), z)?.toISOString()).toBe(
      '2026-12-01T12:00:00.000Z',
    );
    expect(nextAllowedAt(at('2026-12-01T21:30:00Z'), z)?.toISOString()).toBe(
      '2026-12-02T08:00:00.000Z',
    );
    expect(nextAllowedAt(at('2026-12-01T02:00:00Z'), z)?.toISOString()).toBe(
      '2026-12-01T08:00:00.000Z',
    );
  });

  it('handles DST: Berlin spring forward (UTC+2) and fall back (UTC+1)', () => {
    const z = ['Europe/Berlin'];
    // 2026-03-29: clocks jump 02:00 -> 03:00. 09:00 local = 07:00Z.
    expect(nextAllowedAt(at('2026-03-29T01:30:00Z'), z)?.toISOString()).toBe(
      '2026-03-29T07:00:00.000Z',
    );
    // 2026-10-25: clocks fall back 03:00 -> 02:00. 09:00 local = 08:00Z.
    expect(nextAllowedAt(at('2026-10-25T01:30:00Z'), z)?.toISOString()).toBe(
      '2026-10-25T08:00:00.000Z',
    );
  });

  it('handles DST in New York (2026-03-08 and 2026-11-01)', () => {
    const z = ['America/New_York'];
    expect(nextAllowedAt(at('2026-03-08T05:00:00Z'), z)?.toISOString()).toBe(
      '2026-03-08T13:00:00.000Z',
    ); // EDT
    expect(nextAllowedAt(at('2026-11-01T05:00:00Z'), z)?.toISOString()).toBe(
      '2026-11-01T14:00:00.000Z',
    ); // EST
  });

  it('multiple zones: only the intersection of every zone window is allowed', () => {
    const z = ['America/New_York', 'America/Los_Angeles']; // ET 12:00-21:00 is allowed in both
    expect(isAllowedAt(at('2026-12-01T15:00:00Z'), z)).toBe(false); // 10 ET / 07 PT
    expect(isAllowedAt(at('2026-12-01T17:00:00Z'), z)).toBe(true); // 12 ET / 09 PT
    expect(nextAllowedAt(at('2026-12-01T15:00:00Z'), z)?.toISOString()).toBe(
      '2026-12-01T17:00:00.000Z',
    );
    expect(windowEnd(at('2026-12-01T17:00:00Z'), z)?.toISOString()).toBe(
      '2026-12-02T02:00:00.000Z',
    ); // 21 ET
  });

  it('returns null when no window exists (no zones)', () => {
    expect(nextAllowedAt(at('2026-12-01T12:00:00Z'), [])).toBeNull();
    expect(isAllowedAt(at('2026-12-01T12:00:00Z'), [])).toBe(false);
  });

  it('candidate zones: phone country first, address state narrows US/CA/AU', () => {
    expect(candidateZones({ phoneE164: '+4915112345678' })).toEqual(['Europe/Berlin']);
    expect(
      candidateZones({ phoneE164: '+12025550123', province: 'CA', countryCode: 'US' }),
    ).toEqual(['America/Los_Angeles']);
    expect(
      candidateZones({ phoneE164: '+12025550123', province: 'NY', countryCode: 'US' }),
    ).toEqual(['America/New_York']);
    const us = candidateZones({ phoneE164: '+12025550123' });
    expect(us).toContain('America/New_York');
    expect(us).toContain('America/Los_Angeles');
    expect(candidateZones({ phoneE164: null, countryCode: null })).toEqual([]);
  });

  it('phone country wins over a conflicting address country', () => {
    // German mobile, shipping to France: the phone rings in Germany's timezone (same here, but proves precedence).
    expect(
      candidateZones({ phoneE164: '+4915112345678', countryCode: 'US', province: 'CA' }),
    ).toEqual(['Europe/Berlin']);
  });
});

describe('holdout bucket', () => {
  it('is deterministic per (tenant, customer) and in 0..99', () => {
    const a = holdoutBucket('t1', 'cust-1');
    expect(holdoutBucket('t1', 'cust-1')).toBe(a);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(100);
  });

  it('differs across tenants for the same customer key', () => {
    const diffs = Array.from(
      { length: 50 },
      (_, i) => holdoutBucket('t1', `c${i}`) !== holdoutBucket('t2', `c${i}`),
    );
    expect(diffs.filter(Boolean).length).toBeGreaterThan(40);
  });

  it('is roughly uniform: ~10% under bucket 10 over 10k customers', () => {
    let n = 0;
    for (let i = 0; i < 10_000; i++) if (holdoutBucket('tenant', `customer-${i}`) < 10) n++;
    expect(n).toBeGreaterThan(850);
    expect(n).toBeLessThan(1150);
  });
});

describe('inbound keyword classification', () => {
  it.each([
    'STOP',
    'stop',
    ' Stop. ',
    'STOPALL',
    'unsubscribe',
    'Cancel',
    'END',
    'quit',
    'stop please',
  ])('opt-out: %s', (b) => {
    expect(classifyInbound(b)).toBe('opt_out');
  });
  it.each(['START', 'start', 'Unstop'])('opt-in: %s', (b) =>
    expect(classifyInbound(b)).toBe('opt_in'),
  );
  it.each(['HELP', 'help ', 'Info'])('help: %s', (b) => expect(classifyInbound(b)).toBe('help'));
  it.each([
    'can I talk to a person?',
    'Please have someone call me',
    'real human pls',
    'agent',
    'Representative',
  ])('human request: %s', (b) => expect(classifyInbound(b)).toBe('human'));
  it.each(['thanks!', 'what is in my cart', 'I will buy tomorrow', "don't stop the deals"])(
    'other: %s',
    (b) => expect(classifyInbound(b)).toBe('other'),
  );
});
