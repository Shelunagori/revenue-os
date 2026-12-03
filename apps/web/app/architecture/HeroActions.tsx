'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, setAccessToken } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { REPO } from './content';

export function HeroActions() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function tryDemo() {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ accessToken: string }>('/auth/demo', {
        method: 'POST',
        body: JSON.stringify({ as: 'merchant' }),
      });
      setAccessToken(r.accessToken);
      await refresh();
      router.push('/app');
    } catch {
      setError('The demo could not start. If the server was asleep, try again in a few seconds.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="flex flex-wrap gap-3">
        <button type="button" className="btn-primary" onClick={tryDemo} disabled={busy}>
          {busy ? 'Opening the demo store…' : 'Try the demo'}
        </button>
        <a className="btn-secondary" href={REPO} target="_blank" rel="noreferrer">
          GitHub
        </a>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
