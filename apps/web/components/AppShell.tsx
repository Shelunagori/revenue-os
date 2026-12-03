'use client';

import * as D from '@radix-ui/react-dialog';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  HumanQueueResponse,
  IntegrationsResponse,
  JourneySettings,
  JourneysResponse,
} from '@revenue-os/shared';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Skeleton } from './kit/primitives';
import { CommandPalette } from './shell/CommandPalette';
import { ShellCtx, type ShellState } from './shell/context';
import { Sidebar } from './shell/Sidebar';

/** App frame for merchants and operators: sidebar (drawer on mobile), ⌘K, shared counts. */
export function AppShell({
  children,
  operator = false,
}: {
  children: ReactNode;
  operator?: boolean;
}) {
  const { status, me } = useAuth();
  const router = useRouter();
  const path = usePathname();
  const [palette, setPalette] = useState(false);
  const [menu, setMenu] = useState(false);
  const [simulated, setSimulated] = useState(false);
  const [platform, setPlatform] = useState<ShellState['platform']>(null);
  const [counts, setCounts] = useState<ShellState['counts']>({ inProgress: null, closers: null });

  useEffect(() => {
    if (status === 'anonymous') router.replace('/login');
    if (status === 'authenticated' && me) {
      const isOperator = me.user.role === 'platform_admin';
      if (isOperator && !operator) router.replace('/operator');
      if (!isOperator && operator) router.replace('/app');
    }
  }, [status, me, operator, router]);

  const merchant =
    status === 'authenticated' && !!me && me.user.role !== 'platform_admin' && !operator;
  const refreshCounts = useCallback(() => {
    if (!merchant) return;
    void api<JourneysResponse>('/journeys?limit=10&range=30d')
      .then((r) => setCounts((c) => ({ ...c, inProgress: r.counts.in_progress })))
      .catch(() => undefined);
    void api<HumanQueueResponse>('/human-queue?limit=10')
      .then((r) => setCounts((c) => ({ ...c, closers: r.total })))
      .catch(() => undefined);
  }, [merchant]);

  useEffect(() => {
    if (!merchant) return;
    refreshCounts();
    void api<JourneySettings>('/settings/journey')
      .then((s) => setSimulated(s.simulatedMode))
      .catch(() => undefined);
    void api<IntegrationsResponse>('/integrations')
      .then((i) => setPlatform(i.shopify.some((s) => !s.uninstalledAt) ? 'Shopify' : 'Webhook'))
      .catch(() => undefined);
  }, [merchant, refreshCounts]);

  useEffect(() => setMenu(false), [path]);
  useEffect(() => {
    const open = () => setMenu(true);
    window.addEventListener('shell:menu', open);
    return () => window.removeEventListener('shell:menu', open);
  }, []);

  const value = useMemo<ShellState | null>(
    () =>
      me
        ? {
            me,
            operator,
            simulated,
            platform,
            counts,
            openPalette: () => setPalette(true),
            refreshCounts,
          }
        : null,
    [me, operator, simulated, platform, counts, refreshCounts],
  );

  if (status !== 'authenticated' || !value) {
    return (
      <div className="flex min-h-screen" role="status" aria-label="Loading">
        <div className="hidden w-[260px] border-r border-border p-4 lg:block">
          <Skeleton className="h-8 w-32" />
          <Skeleton className="mt-6 h-12 w-full" />
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="mt-3 h-6 w-full" />
          ))}
        </div>
        <div className="flex-1 p-8">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="mt-6 h-40 w-full" />
        </div>
      </div>
    );
  }

  return (
    <ShellCtx.Provider value={value}>
      <div className="min-h-screen lg:grid lg:grid-cols-[260px_minmax(0,1fr)]">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 btn-primary"
        >
          Skip to content
        </a>
        <aside className="sticky top-0 hidden h-screen border-r border-border bg-subtle lg:block">
          <Sidebar />
        </aside>
        <D.Root open={menu} onOpenChange={setMenu}>
          <D.Portal>
            <D.Overlay className="fixed inset-0 z-40 bg-black/30 lg:hidden" />
            <D.Content className="fixed inset-y-0 left-0 z-50 w-[280px] border-r border-border bg-subtle outline-none lg:hidden">
              <D.Title className="sr-only">Navigation</D.Title>
              <D.Description className="sr-only">Main navigation</D.Description>
              <Sidebar onNavigate={() => setMenu(false)} />
            </D.Content>
          </D.Portal>
        </D.Root>
        <main id="main" className="min-w-0">
          {children}
        </main>
      </div>
      <CommandPalette open={palette} onOpenChange={setPalette} />
    </ShellCtx.Provider>
  );
}
