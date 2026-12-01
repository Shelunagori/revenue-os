'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { checkHealth, UNAVAILABLE_EVENT } from '../lib/api';

interface Props {
  /** Resolves true when the API is healthy. Injected for tests. */
  check?: () => Promise<boolean>;
  /** Show the popup if no healthy answer within this time. */
  delayMs?: number;
  /** Re-check interval while the server is down. */
  pollMs?: number;
}

/**
 * Render's free tier sleeps when idle; the first request can take 30-60s.
 * Shows a friendly notice instead of a hung UI and closes itself once /health is up.
 */
export function WakeUpPopup({ check = checkHealth, delayMs = 2000, pollMs = 2000 }: Props) {
  const [visible, setVisible] = useState(false);
  const running = useRef(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const alive = useRef(true);

  const clearTimers = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };

  const start = useCallback(() => {
    if (running.current) return;
    running.current = true;
    timers.current.push(
      setTimeout(() => {
        if (alive.current && running.current) setVisible(true);
      }, delayMs),
    );

    const attempt = async () => {
      let ok = false;
      try {
        ok = await check();
      } catch {
        ok = false;
      }
      if (!alive.current) return;
      if (ok) {
        running.current = false;
        clearTimers();
        setVisible(false);
      } else {
        setVisible(true);
        timers.current.push(setTimeout(() => void attempt(), pollMs));
      }
    };
    void attempt();
  }, [check, delayMs, pollMs]);

  useEffect(() => {
    alive.current = true;
    start();
    window.addEventListener(UNAVAILABLE_EVENT, start);
    return () => {
      alive.current = false;
      running.current = false;
      clearTimers();
      window.removeEventListener(UNAVAILABLE_EVENT, start);
    };
  }, [start]);

  if (!visible) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="status"
        aria-live="polite"
        className="w-full max-w-sm rounded-xl bg-white p-6 text-center shadow-xl"
      >
        <div className="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-4 border-slate-200 border-t-indigo-600" />
        <p className="font-medium text-slate-900">Server is waking up, few seconds...</p>
        <p className="mt-2 text-sm text-slate-500">
          The demo API runs on a free tier that sleeps when idle. This closes automatically.
        </p>
      </div>
    </div>
  );
}
