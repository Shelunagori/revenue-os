'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  BarChart3,
  ChevronsUpDown,
  CreditCard,
  LayoutGrid,
  LogOut,
  MessageSquare,
  Monitor,
  Moon,
  Plug,
  Settings,
  ShoppingCart,
  Sun,
  Building2,
  UserCheck,
  type LucideIcon,
} from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { Avatar } from '../kit/primitives';
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '../kit/overlays';
import { useShell } from './context';
import { Logo } from './Logo';
import { THEMES, useTheme } from './ThemeMenu';

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  count?: number | null;
  tone?: 'warn';
};

export function useNav(): NavItem[][] {
  const { counts, operator } = useShell();
  if (operator) return [[{ href: '/operator', label: 'Merchants', icon: Building2 }]];
  return [
    [
      { href: '/app', label: 'Overview', icon: LayoutGrid },
      { href: '/app/recovery', label: 'Recovery', icon: ShoppingCart, count: counts.inProgress },
      { href: '/app/conversations', label: 'Conversations', icon: MessageSquare },
      {
        href: '/app/closers',
        label: 'Closer queue',
        icon: UserCheck,
        count: counts.closers,
        tone: 'warn',
      },
      { href: '/app/wallet', label: 'Wallet & billing', icon: CreditCard },
      { href: '/app/incrementality', label: 'Incrementality', icon: BarChart3 },
    ],
    [
      { href: '/app/integrations', label: 'Integrations', icon: Plug },
      { href: '/app/settings', label: 'Settings', icon: Settings },
    ],
  ];
}

const THEME_ICON = { system: Monitor, light: Sun, dark: Moon };

export function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const { me, operator, platform } = useShell();
  const path = usePathname();
  const nav = useNav();
  const { logout } = useAuth();
  const router = useRouter();
  const theme = useTheme();
  const name = operator ? 'Operator console' : (me.tenant?.name ?? 'Store');
  const sub = operator
    ? 'All merchants'
    : [platform, me.user.isDemo ? 'Demo' : null].filter(Boolean).join(' · ');

  return (
    <div className="flex h-full flex-col gap-4 px-3 py-4">
      <Link href={operator ? '/operator' : '/app'} className="px-2 py-1" onClick={onNavigate}>
        <Logo />
      </Link>

      {/* Store switcher: one store per account today (multi-store is in pending.md) */}
      <Menu
        label="Store"
        align="start"
        trigger={
          <button className="flex w-full items-center gap-2.5 rounded-card border border-border bg-surface px-2.5 py-2 text-left hover:bg-subtle">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-accent-soft text-xs font-bold text-accent-text">
              {name
                .split(/\s+/)
                .slice(0, 2)
                .map((w) => w[0])
                .join('')
                .toUpperCase()}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-fg">{name}</span>
              {sub && <span className="block truncate text-sm text-fg-2">{sub}</span>}
            </span>
            <ChevronsUpDown className="h-4 w-4 text-fg-3" aria-hidden="true" />
          </button>
        }
      >
        <MenuLabel>Your stores</MenuLabel>
        <MenuItem checked onSelect={() => undefined}>
          {name}
        </MenuItem>
      </Menu>

      <nav aria-label="Main" className="flex flex-col gap-1">
        {nav.map((group, gi) => (
          <div
            key={gi}
            className={gi > 0 ? 'mt-2 border-t border-border pt-3' : 'flex flex-col gap-0.5'}
          >
            {group.map((n) => {
              const active =
                n.href === '/app' || n.href === '/operator'
                  ? path === n.href
                  : path.startsWith(n.href);
              const I = n.icon;
              return (
                <Link
                  key={n.href}
                  href={n.href}
                  onClick={onNavigate}
                  aria-current={active ? 'page' : undefined}
                  className={`flex h-9 items-center gap-2.5 rounded-control px-2.5 text-md ${
                    active
                      ? 'border border-border bg-surface font-medium text-fg shadow-sm'
                      : 'text-fg-2 hover:bg-muted hover:text-fg'
                  }`}
                >
                  <I className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="flex-1">{n.label}</span>
                  {n.count ? (
                    <span
                      className={`num rounded-md px-1.5 text-sm ${n.tone === 'warn' ? 'bg-warn-soft text-warn' : 'bg-muted text-fg-2'}`}
                      aria-label={`${n.count} ${n.tone === 'warn' ? 'waiting' : 'in progress'}`}
                    >
                      {n.count.toLocaleString('en-US')}
                    </span>
                  ) : null}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="mt-auto">
        <Menu
          label="Account"
          align="start"
          trigger={
            <button className="flex w-full items-center gap-2.5 rounded-control px-2 py-2 text-left hover:bg-muted">
              <Avatar
                name={operator ? 'Operator' : me.user.isDemo ? 'Demo Merchant' : me.user.email}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-fg">
                  {me.user.isDemo ? (operator ? 'Demo Operator' : 'Demo Merchant') : me.user.email}
                </span>
                <span className="block text-sm capitalize text-fg-2">
                  {me.user.role.replace('_', ' ')}
                </span>
              </span>
            </button>
          }
        >
          <MenuLabel>Theme</MenuLabel>
          {THEMES.map((t) => {
            const I = THEME_ICON[t.value];
            return (
              <MenuItem
                key={t.value}
                checked={theme.choice === t.value}
                onSelect={() => theme.set(t.value)}
              >
                <I className="h-4 w-4 text-fg-2" aria-hidden="true" /> {t.label}
              </MenuItem>
            );
          })}
          <MenuSeparator />
          <MenuItem
            onSelect={async () => {
              await logout();
              router.push('/');
            }}
          >
            <LogOut className="h-4 w-4 text-fg-2" aria-hidden="true" /> Log out
          </MenuItem>
        </Menu>
      </div>
    </div>
  );
}
