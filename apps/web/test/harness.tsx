import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { vi } from 'vitest';
import { ShellCtx, type ShellState } from '../components/shell/context';

/** URL state for the mocked next/navigation: tests read and assert it. */
export const nav = {
  path: '/app',
  params: new URLSearchParams(),
  pushed: [] as string[],
};
export const navMock = {
  useSearchParams: () => nav.params,
  usePathname: () => nav.path,
  useRouter: () => ({
    replace: (href: string) => {
      const u = new URL(href, 'http://x');
      nav.path = u.pathname;
      nav.params = u.searchParams;
    },
    push: (href: string) => nav.pushed.push(href),
  }),
};
export function resetNav(path = '/app', query = '') {
  nav.path = path;
  nav.params = new URLSearchParams(query);
  nav.pushed = [];
}

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** fetch mock: first route whose prefix matches `/api/v1<path>` answers. Records calls. */
export function mockApi(
  routes: [string | RegExp, unknown | ((url: string, init?: RequestInit) => unknown)][],
) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input).replace(/^\/api\/v1/, '');
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    for (const [m, body] of routes) {
      if (typeof m === 'string' ? url.startsWith(m) : m.test(url)) {
        const b =
          typeof body === 'function'
            ? (body as (u: string, i?: RequestInit) => unknown)(url, init)
            : body;
        return b instanceof Response ? b : json(200, b);
      }
    }
    return json(404, { error: { code: 'NOT_FOUND', message: `unmocked ${url}` } });
  });
  return { calls, f };
}

export const ME = {
  user: {
    id: '00000000-0000-0000-0000-000000000001',
    email: 'demo@revenue-os.dev',
    role: 'owner' as const,
    tenantId: '00000000-0000-0000-0000-0000000000aa',
    isDemo: true,
  },
  tenant: {
    id: '00000000-0000-0000-0000-0000000000aa',
    name: 'Brickell Bike Supply',
    slug: 'brickell',
    timezone: 'America/New_York',
  },
};

export function renderInShell(ui: ReactNode, over: Partial<ShellState> = {}) {
  const value: ShellState = {
    me: ME,
    operator: false,
    simulated: true,
    platform: 'Shopify',
    counts: { inProgress: 68, closers: 6 },
    openPalette: vi.fn(),
    refreshCounts: vi.fn(),
    ...over,
  };
  return render(<ShellCtx.Provider value={value}>{ui}</ShellCtx.Provider>);
}

export const page = <T,>(items: T[], extra: Record<string, unknown> = {}) => ({
  items,
  nextCursor: null,
  prevCursor: null,
  total: items.length,
  ...extra,
});
