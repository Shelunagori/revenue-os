import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '../lib/auth';

function Probe() {
  const { status } = useAuth();
  return <p>{status}</p>;
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ME = {
  user: { id: 'u', email: 'demo@revenue-os.dev', role: 'owner', isDemo: true },
  tenant: { id: 't', name: 'Brickell Bike Supply' },
};

describe('session restore', () => {
  afterEach(() => vi.restoreAllMocks());
  it('a rate-limited /me is retried, not treated as logged out', async () => {
    let me = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) => {
      const url = String(u);
      if (url.endsWith('/auth/refresh')) return json(200, { accessToken: 'a' });
      if (url.endsWith('/auth/me'))
        return ++me === 1
          ? json(429, { error: { code: 'RATE_LIMITED', message: 'slow down' } })
          : json(200, ME);
      return json(404, {});
    });
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(screen.getByText('authenticated')).toBeTruthy(), { timeout: 3000 });
    expect(me).toBe(2);
  });
  it('a rejected refresh (401) is anonymous right away', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      json(401, { error: { code: 'UNAUTHORIZED', message: 'no' } }),
    );
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    expect(await screen.findByText('anonymous')).toBeTruthy();
  });
});
