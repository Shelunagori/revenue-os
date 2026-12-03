import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, pageFrom } from '../src/lib/paging.js';

describe('keyset paging helpers', () => {
  it('round-trips a cursor (sort value + id + direction)', () => {
    const c = encodeCursor({ v: 1234, id: 'a1', d: 'next' });
    expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(c)).toEqual({ v: 1234, id: 'a1', d: 'next' });
  });

  it('rejects tampered cursors as validation errors, never throws raw', () => {
    expect(() => decodeCursor('bm90LWpzb24')).toThrow(/cursor/i);
    expect(() =>
      decodeCursor(Buffer.from('{"v":{"x":1},"id":"a","d":"next"}').toString('base64url')),
    ).toThrow(/cursor/i);
    expect(() =>
      decodeCursor(Buffer.from('{"v":1,"id":"a","d":"sideways"}').toString('base64url')),
    ).toThrow(/cursor/i);
  });

  it('pageFrom: limit+1 rows → next cursor; prev only when a cursor was given', () => {
    const rows = [1, 2, 3, 4].map((n) => ({ id: `r${n}`, s: n }));
    const p = pageFrom(rows, { limit: 3, cursor: undefined, key: (r) => [r.s, r.id] });
    expect(p.rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(decodeCursor(p.nextCursor!)).toEqual({ v: 3, id: 'r3', d: 'next' });
    expect(p.prevCursor).toBeNull();

    const p2 = pageFrom(rows.slice(0, 2), {
      limit: 3,
      cursor: { v: 0, id: 'x', d: 'next' },
      key: (r) => [r.s, r.id],
    });
    expect(p2.nextCursor).toBeNull();
    expect(decodeCursor(p2.prevCursor!)).toEqual({ v: 1, id: 'r1', d: 'prev' });
  });

  it('pageFrom going backwards: rows arrive reversed, are flipped, and keep a next cursor', () => {
    // fetched in reverse order with limit+1 → there is still an earlier page
    const rev = [5, 4, 3, 2].map((n) => ({ id: `r${n}`, s: n }));
    const p = pageFrom(rev, {
      limit: 3,
      cursor: { v: 6, id: 'r6', d: 'prev' },
      key: (r) => [r.s, r.id],
    });
    expect(p.rows.map((r) => r.id)).toEqual(['r3', 'r4', 'r5']);
    expect(decodeCursor(p.prevCursor!)).toMatchObject({ id: 'r3', d: 'prev' });
    expect(decodeCursor(p.nextCursor!)).toMatchObject({ id: 'r5', d: 'next' });
  });
});
