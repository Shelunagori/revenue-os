import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DateRange, ListQuery, PageSize, page, rangeBounds } from './lists.js';

describe('list contracts', () => {
  it('page size is one of 10/25/50, default 25', () => {
    expect(PageSize.parse(undefined)).toBe(25);
    expect(PageSize.parse('50')).toBe(50);
    expect(() => PageSize.parse('51')).toThrow();
    expect(() => PageSize.parse('1000')).toThrow();
  });

  it('ListQuery is strict and bounds the cursor', () => {
    const Q = ListQuery({
      sort: ['started', 'cart'] as const,
      filters: { status: z.string().optional() },
    });
    expect(Q.parse({}).sort).toBe('started');
    expect(Q.parse({ dir: 'asc', sort: 'cart', status: 'x' })).toMatchObject({
      dir: 'asc',
      sort: 'cart',
    });
    expect(() => Q.parse({ evil: '1' })).toThrow();
    expect(() => Q.parse({ sort: 'password' })).toThrow();
    expect(() => Q.parse({ cursor: 'a'.repeat(600) })).toThrow();
    expect(() => Q.parse({ cursor: "x' OR 1=1" })).toThrow();
    expect(() => Q.parse({ q: 'a'.repeat(101) })).toThrow();
  });

  it('page() wraps items with cursors and total', () => {
    const P = page(z.object({ id: z.string() }));
    expect(
      P.parse({ items: [{ id: 'a' }], nextCursor: null, prevCursor: null, total: 1 }).total,
    ).toBe(1);
    expect(() => P.parse({ items: [], total: -1, nextCursor: null, prevCursor: null })).toThrow();
  });

  it('range bounds: current and previous period of equal length, today from local midnight UTC', () => {
    const now = new Date('2026-12-03T15:00:00Z');
    const r = rangeBounds('7d', now);
    expect(r.from.toISOString()).toBe('2026-11-26T15:00:00.000Z');
    expect(r.prevFrom.toISOString()).toBe('2026-11-19T15:00:00.000Z');
    expect(r.to).toEqual(now);
    expect(rangeBounds('today', now).from.toISOString()).toBe('2026-12-03T00:00:00.000Z');
    expect(DateRange.parse(undefined)).toBe('7d');
  });
});
