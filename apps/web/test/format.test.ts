import { describe, expect, it } from 'vitest';
import { ago, delta, initials, toCsv } from '../lib/format';
import { qs } from '../lib/url-state';

describe('format helpers', () => {
  it('delta vs previous period; no base → null', () => {
    expect(delta(130, 100)).toBeCloseTo(0.3);
    expect(delta(5, 0)).toBeNull();
  });
  it('ago is short', () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    expect(ago('2026-12-03T11:58:00Z', now)).toBe('2m');
    expect(ago('2026-12-03T09:00:00Z', now)).toBe('3h');
  });
  it('initials', () => {
    expect(initials('Ava')).toBe('AV');
    expect(initials('Brickell Bike Supply')).toBe('BB');
    expect(initials(null)).toBe('?');
  });
  it('CSV quotes and defuses formulas', () => {
    expect(toCsv([['a,b', '=SUM(A1)', 'say "hi"', null]])).toBe('"a,b",\'=SUM(A1),"say ""hi""",');
  });
  it('qs drops empty values', () => {
    expect(qs({ a: 1, b: '', c: undefined, d: 'x y' })).toBe('?a=1&d=x+y');
  });
});
