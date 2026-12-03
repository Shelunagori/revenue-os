import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { AppError } from './errors.js';

/**
 * Keyset (cursor) pagination. Order is always (sort value, id) so ties never skip or repeat rows.
 * A cursor names the boundary row and the direction; it is not signed: changing it only moves
 * the window inside rows that RLS already lets this tenant read.
 */
const SortValue = z.union([z.string().max(200), z.number().finite()]);
const CursorShape = z
  .object({ v: SortValue, id: z.string().max(64), d: z.enum(['next', 'prev']) })
  .strict();
export type Cursor = z.infer<typeof CursorShape>;

export const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');

export function decodeCursor(s: string): Cursor {
  try {
    return CursorShape.parse(JSON.parse(Buffer.from(s, 'base64url').toString('utf8')));
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid cursor');
  }
}

/**
 * WHERE clause for the page after/before the cursor. `asc` is the requested order; going back
 * flips the comparison, and the caller flips ORDER BY with `flip()`.
 */
export function keysetWhere(
  sortExpr: RawBuilder<unknown>,
  idExpr: RawBuilder<unknown>,
  cursor: Cursor,
  dir: 'asc' | 'desc',
): RawBuilder<boolean> {
  const forward = (dir === 'asc') === (cursor.d === 'next');
  return forward
    ? sql<boolean>`(${sortExpr}, ${idExpr}) > (${cursor.v}, ${cursor.id})`
    : sql<boolean>`(${sortExpr}, ${idExpr}) < (${cursor.v}, ${cursor.id})`;
}

/** Effective ORDER BY direction for this request (reversed when paging backwards). */
export const effectiveDir = (dir: 'asc' | 'desc', cursor?: Cursor): 'asc' | 'desc' =>
  cursor?.d === 'prev' ? (dir === 'asc' ? 'desc' : 'asc') : dir;

/** Rows fetched with limit+1 in effective order → the page in display order plus cursors. */
export function pageFrom<R>(
  fetched: R[],
  o: { limit: number; cursor: Cursor | undefined; key: (r: R) => [string | number, string] },
): { rows: R[]; nextCursor: string | null; prevCursor: string | null } {
  const back = o.cursor?.d === 'prev';
  const more = fetched.length > o.limit;
  const rows = fetched.slice(0, o.limit);
  if (back) rows.reverse();
  const at = (r: R | undefined, d: 'next' | 'prev') => {
    if (!r) return null;
    const [v, id] = o.key(r);
    return encodeCursor({ v, id, d });
  };
  const hasNext = back ? true : more;
  const hasPrev = back ? more : !!o.cursor;
  return {
    rows,
    nextCursor: hasNext && rows.length ? at(rows[rows.length - 1], 'next') : null,
    prevCursor: hasPrev && rows.length ? at(rows[0], 'prev') : null,
  };
}
