'use client';

import { useEffect, useState } from 'react';

/** Resolved token values for libraries that need literal colours (recharts SVG attributes). */
export function useTokens<K extends string>(names: readonly K[]): Record<K, string> {
  const read = () =>
    Object.fromEntries(
      names.map((n) => [
        n,
        typeof window === 'undefined'
          ? ''
          : getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim(),
      ]),
    ) as Record<K, string>;
  const [v, setV] = useState<Record<K, string>>(() => read());
  useEffect(() => {
    setV(read());
    const mo = new MutationObserver(() => setV(read()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, [names.join()]);
  return v;
}
