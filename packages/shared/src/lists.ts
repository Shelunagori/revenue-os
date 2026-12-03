import { z } from 'zod';

/** Every paginated list shares this shape (server-side, keyset cursors; ADR in decisions-log D8). */
export const PageSize = z.coerce
  .number()
  .int()
  .refine((n) => n === 10 || n === 25 || n === 50, 'page size must be 10, 25 or 50')
  .default(25);

/** Opaque base64url cursor. Tampering only moves the window inside rows RLS already allows. */
export const Cursor = z
  .string()
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/);
export const SortDir = z.enum(['asc', 'desc']);
export const DateRange = z.enum(['today', '7d', '30d', '90d']).default('7d');
export type DateRange = z.infer<typeof DateRange>;
export const SearchText = z.string().trim().max(100);

export function ListQuery<S extends readonly [string, ...string[]], F extends z.ZodRawShape>(o: {
  sort: S;
  filters: F;
}) {
  return z
    .object({
      cursor: Cursor.optional(),
      limit: PageSize,
      sort: z.enum(o.sort).default(o.sort[0] as S[number] as never),
      dir: SortDir.default('desc'),
      q: SearchText.optional(),
      ...o.filters,
    })
    .strict();
}

export function page<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: Cursor.nullable(),
    prevCursor: Cursor.nullable(),
    total: z.number().int().min(0),
  });
}
export type Page<T> = {
  items: T[];
  nextCursor: string | null;
  prevCursor: string | null;
  total: number;
};

const DAY = 86_400_000;
/** Current window [from, to) and the previous window of equal length [prevFrom, from). */
export function rangeBounds(range: DateRange, now: Date) {
  const to = now;
  const from =
    range === 'today'
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
      : new Date(now.getTime() - { '7d': 7, '30d': 30, '90d': 90 }[range] * DAY);
  const prevFrom = new Date(from.getTime() - (to.getTime() - from.getTime()));
  return { from, to, prevFrom };
}
