'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useMemo } from 'react';
import type { DateRange } from '@revenue-os/shared';

export const RANGES: { value: DateRange; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
];

/**
 * Page state lives in the URL (range, tab, filters, cursor, open drawer) so any view can be
 * shared or reloaded. Setting a filter resets the cursor: page 1 of the new result.
 */
export function useUrlState(defaultRange: DateRange = '7d') {
  const params = useSearchParams();
  const router = useRouter();
  const path = usePathname();

  const get = useCallback((k: string) => params.get(k) ?? undefined, [params]);
  const set = useCallback(
    (
      patch: Record<string, string | number | null | undefined>,
      opts: { keepCursor?: boolean } = {},
    ) => {
      const next = new URLSearchParams(params.toString());
      if (!opts.keepCursor && !('cursor' in patch)) {
        next.delete('cursor');
        next.delete('p');
      }
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined || v === '') next.delete(k);
        else next.set(k, String(v));
      }
      const q = next.toString();
      router.replace(q ? `${path}?${q}` : path, { scroll: false });
    },
    [params, path, router],
  );
  const range = (
    RANGES.some((r) => r.value === params.get('range')) ? params.get('range') : defaultRange
  ) as DateRange;
  return useMemo(() => ({ get, set, range, params }), [get, set, range, params]);
}

/** Build an API query string from defined values only. */
export function qs(o: Record<string, string | number | boolean | null | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o))
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}
