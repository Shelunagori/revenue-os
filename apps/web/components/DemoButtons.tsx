'use client';

import { useState } from 'react';
import { api, ApiError, setAccessToken } from '../lib/api';

type As = 'merchant' | 'operator';

async function demoLogin(as: As) {
  const r = await api<{ accessToken: string }>('/auth/demo', {
    method: 'POST',
    body: JSON.stringify({ as }),
  });
  setAccessToken(r.accessToken);
}

/** "Try as merchant" / "Try as operator": no passwords to type. */
export function DemoButtons({
  onDone,
  login = demoLogin,
}: {
  onDone: (path: string) => void;
  login?: (as: As) => Promise<void>;
}) {
  const [busy, setBusy] = useState<As | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function go(as: As) {
    setBusy(as);
    setError(null);
    try {
      await login(as);
      onDone(as === 'merchant' ? '/app' : '/operator');
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === 'NOT_FOUND'
          ? 'The demo data is not loaded yet. Run pnpm db:seed, then try again.'
          : 'The demo could not start. If the server was asleep, try again in a few seconds.',
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <div className="flex flex-wrap gap-3">
        <button className="btn-primary" disabled={!!busy} onClick={() => go('merchant')}>
          {busy === 'merchant' ? 'Opening the store…' : 'Try as merchant'}
        </button>
        <button
          className="btn-quiet px-5 py-2.5 text-base"
          disabled={!!busy}
          onClick={() => go('operator')}
        >
          {busy === 'operator' ? 'Opening the console…' : 'Try as operator'}
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-sm text-alert">
          {error}
        </p>
      )}
    </div>
  );
}
