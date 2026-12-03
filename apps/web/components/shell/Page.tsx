'use client';

import { Download, Menu as MenuIcon, Search } from 'lucide-react';
import type { ReactNode } from 'react';
import type { DateRange } from '@revenue-os/shared';
import { RANGES, useUrlState } from '../../lib/url-state';
import { Kbd, Segmented } from '../kit/primitives';
import { useShell } from './context';

/**
 * Top bar + content for every page: breadcrumb, title, simulated badge, ⌘K search, date range
 * (in the URL), Export. Content fills the width up to 1600 px.
 */
export function Page({
  title,
  range = true,
  defaultRange = '7d',
  rangeOptions = RANGES,
  onExport,
  actions,
  children,
  onMenu,
}: {
  title: string;
  range?: boolean;
  /** The range shown when the URL has none (Incrementality reads best over 30 days). */
  defaultRange?: DateRange;
  rangeOptions?: typeof RANGES;
  onExport?: () => void;
  actions?: ReactNode;
  children: ReactNode;
  onMenu?: () => void;
}) {
  const { me, operator, simulated, openPalette } = useShell();
  const url = useUrlState(defaultRange);
  return (
    <>
      <header className="sticky top-0 z-20 border-b border-border bg-surface/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3 sm:px-8 lg:py-4">
          <button
            className="btn-secondary h-9 w-9 px-0 lg:hidden"
            onClick={onMenu ?? (() => window.dispatchEvent(new Event('shell:menu')))}
            aria-label="Open navigation"
          >
            <MenuIcon className="h-4 w-4" aria-hidden="true" />
          </button>
          <div className="min-w-0 flex-1">
            <p className="truncate text-base text-fg-2">
              {operator ? 'Operator console' : me.tenant?.name}
            </p>
            <div className="flex items-center gap-3">
              <h1 className="text-lg font-semibold leading-tight tracking-tight text-fg sm:truncate sm:text-xl">
                {title}
              </h1>
              {simulated && !operator && (
                <span className="chip chip-green hidden sm:inline-flex">
                  <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />{' '}
                  Simulated mode
                </span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={openPalette}
              className="field hidden w-64 items-center gap-2 text-left text-fg-3 hover:border-fg-3 md:flex"
              aria-label="Search shoppers, orders and pages"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
              <span className="flex-1 truncate whitespace-nowrap">Search shoppers, orders…</span>
              <Kbd>⌘K</Kbd>
            </button>
            <button
              onClick={openPalette}
              className="btn-secondary h-9 w-9 px-0 md:hidden"
              aria-label="Search"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
            </button>
            {range && (
              <Segmented<DateRange>
                label="Date range"
                value={url.range}
                options={rangeOptions}
                onChange={(v) => url.set({ range: v === '7d' ? null : v })}
              />
            )}
            {actions}
            {onExport && (
              <button className="btn-secondary" onClick={onExport} aria-label="Export CSV">
                <Download className="h-4 w-4" aria-hidden="true" />{' '}
                <span className="hidden sm:inline">Export</span>
              </button>
            )}
          </div>
        </div>
      </header>
      <div className="mx-auto w-full max-w-[1600px] px-4 py-6 sm:px-8">{children}</div>
    </>
  );
}
