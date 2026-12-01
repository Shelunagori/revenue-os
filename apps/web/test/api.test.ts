import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, getAccessToken, setAccessToken } from '../lib/api';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  setAccessToken(null);
  vi.restoreAllMocks();
});

describe('api client', () => {
  it('sends the bearer token and same-origin credentials', async () => {
    setAccessToken('abc');
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(200, { ok: true }));
    await api('/auth/me');
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('/api/v1/auth/me');
    expect((init!.headers as Headers).get('authorization')).toBe('Bearer abc');
    expect(init!.credentials).toBe('same-origin');
  });

  it('on 401 refreshes once and retries with the new token', async () => {
    setAccessToken('old');
    const f = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED' } }))
      .mockResolvedValueOnce(json(200, { accessToken: 'new' }))
      .mockResolvedValueOnce(json(200, { user: 1 }));
    expect(await api('/auth/me')).toEqual({ user: 1 });
    expect(f.mock.calls[1]![0]).toBe('/api/v1/auth/refresh');
    expect((f.mock.calls[2]![1]!.headers as Headers).get('authorization')).toBe('Bearer new');
    expect(getAccessToken()).toBe('new');
  });

  it('throws ApiError with the server error code when refresh also fails', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'x' } }))
      .mockResolvedValueOnce(json(401, { error: { code: 'UNAUTHORIZED', message: 'x' } }));
    await expect(api('/auth/me')).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    expect(getAccessToken()).toBeNull();
  });

  it('emits api:unavailable on 502/503 or network failure', async () => {
    const seen = vi.fn();
    window.addEventListener('api:unavailable', seen);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockRejectedValueOnce(new TypeError('network'));
    await expect(api('/x')).rejects.toBeTruthy();
    await expect(api('/x')).rejects.toBeTruthy();
    expect(seen).toHaveBeenCalledTimes(2);
  });
});
