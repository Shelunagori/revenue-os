'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { useAuth } from '../lib/auth';

const NAV = [
  ['/app', 'Overview'],
  ['/app/journeys', 'Carts'],
  ['/app/calls', 'Calls'],
  ['/app/closers', 'Closers'],
  ['/app/billing', 'Billing'],
  ['/app/settings', 'Settings'],
] as const;

/** Merchant app frame: left rail on desktop, scrollable top bar on mobile. */
export function AppShell({
  children,
  operator = false,
}: {
  children: ReactNode;
  operator?: boolean;
}) {
  const { status, me, logout } = useAuth();
  const router = useRouter();
  const path = usePathname();

  useEffect(() => {
    if (status === 'anonymous') router.replace('/login');
    if (status === 'authenticated' && me) {
      const isOperator = me.user.role === 'platform_admin';
      if (isOperator && !operator) router.replace('/operator');
      if (!isOperator && operator) router.replace('/app');
    }
  }, [status, me, operator, router]);

  if (status !== 'authenticated' || !me) return <main className="p-8 text-sage">Loading…</main>;

  const out = async () => {
    await logout();
    router.push('/');
  };

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[220px_1fr]">
      <aside className="border-b border-line px-5 py-4 lg:min-h-screen lg:border-b-0 lg:border-r lg:py-8">
        <div className="flex items-center justify-between lg:block">
          <Link
            href={operator ? '/operator' : '/app'}
            className="font-display text-xl font-semibold text-pine"
          >
            Revenue OS
          </Link>
          <button onClick={out} className="text-sm text-sage hover:text-pine lg:hidden">
            Log out
          </button>
        </div>
        <p className="mt-1 hidden flex-wrap items-center gap-x-2 gap-y-1 text-sm text-sage lg:flex">
          <span>{operator ? 'Operator console' : me.tenant?.name}</span>
          {me.user.isDemo && <span className="pill">Demo</span>}
        </p>
        {!operator && (
          <nav
            className="-mx-1 mt-4 flex gap-1 overflow-x-auto lg:mx-0 lg:mt-10 lg:flex-col"
            aria-label="Main"
          >
            {NAV.map(([href, label]) => {
              const active = href === '/app' ? path === '/app' : path.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? 'page' : undefined}
                  className={`whitespace-nowrap rounded-full px-3 py-1.5 text-sm lg:rounded-lg ${active ? 'bg-moss-soft font-semibold text-pine' : 'text-sage hover:text-pine'}`}
                >
                  {label}
                </Link>
              );
            })}
          </nav>
        )}
        <button onClick={out} className="mt-10 hidden text-sm text-sage hover:text-pine lg:block">
          Log out
        </button>
      </aside>
      <main className="mx-auto w-full max-w-5xl px-5 py-8 sm:px-10 lg:py-12">{children}</main>
    </div>
  );
}
