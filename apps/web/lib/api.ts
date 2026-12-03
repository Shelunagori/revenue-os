import type { ErrorCode } from '@revenue-os/shared';

/** Access token lives only in memory (never localStorage). Refresh token is an httpOnly cookie. */
let accessToken: string | null = null;
export const getAccessToken = () => accessToken;
export const setAccessToken = (t: string | null) => {
  accessToken = t;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | 'NETWORK',
    message: string,
  ) {
    super(message);
  }
}

export const UNAVAILABLE_EVENT = 'api:unavailable';
const signalUnavailable = () => {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(UNAVAILABLE_EVENT));
};

async function raw(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set('authorization', `Bearer ${accessToken}`);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { ...init, headers, credentials: 'same-origin' });
  } catch {
    signalUnavailable();
    throw new ApiError(0, 'NETWORK', 'Network error');
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) signalUnavailable();
  return res;
}

async function toError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as {
    error?: { code: ErrorCode; message: string };
  } | null;
  return new ApiError(
    res.status,
    body?.error?.code ?? 'INTERNAL',
    body?.error?.message ?? res.statusText,
  );
}

let refreshing: Promise<boolean> | null = null;
/** Single-flight refresh so parallel 401s don't trigger reuse detection. */
export function refreshSession(): Promise<boolean> {
  refreshing ??= (async () => {
    try {
      const res = await raw('/auth/refresh', { method: 'POST' });
      if (res.status === 401 || res.status === 403) {
        setAccessToken(null);
        return false;
      }
      // Rate limited or server trouble: the session may still be fine, so say so instead of
      // pretending the user is logged out.
      if (!res.ok) throw await toError(res);
      setAccessToken(((await res.json()) as { accessToken: string }).accessToken);
      return true;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res = await raw(path, init);
  if (res.status === 401 && !path.startsWith('/auth/refresh') && !path.startsWith('/auth/login')) {
    if (await refreshSession()) res = await raw(path, init);
  }
  if (!res.ok) throw await toError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function checkHealth(timeoutMs = 5000): Promise<boolean> {
  try {
    const res = await fetch('/api/health', {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}
