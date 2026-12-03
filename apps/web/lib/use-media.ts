import { useSyncExternalStore } from 'react';

/** True below the `sm` breakpoint (640 px). False on the server and where matchMedia is missing. */
export function useIsPhone(): boolean {
  const q = '(max-width: 639.98px)';
  return useSyncExternalStore(
    (cb) => {
      if (typeof window === 'undefined' || !window.matchMedia) return () => {};
      const m = window.matchMedia(q);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(q).matches,
    () => false,
  );
}
