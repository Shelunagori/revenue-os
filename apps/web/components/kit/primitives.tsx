'use client';

import type { ReactNode } from 'react';
import { AlertTriangle, Inbox, RotateCw } from 'lucide-react';
import { initials } from '../../lib/format';

export type Tone = 'green' | 'amber' | 'blue' | 'grey' | 'red';

/** Status chip: colour carries one meaning, and a word always comes with it. */
export function Badge({
  tone,
  children,
  className = '',
}: {
  tone: Tone;
  children: ReactNode;
  className?: string;
}) {
  return <span className={`chip chip-${tone} ${className}`}>{children}</span>;
}

export function Card({
  title,
  action,
  children,
  className = '',
  pad = true,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  pad?: boolean;
}) {
  return (
    <section className={`card ${className}`}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 px-5 pt-4">
          {title && <h2 className="section-title">{title}</h2>}
          {action}
        </header>
      )}
      <div className={pad ? 'p-5' : ''}>{children}</div>
    </section>
  );
}

export function Skeleton({ className = 'h-4 w-full' }: { className?: string }) {
  return <span aria-hidden="true" className={`skeleton block ${className}`} />;
}

/** Table-shaped placeholder while a list loads. */
export function TableSkeleton({ rows = 6, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div role="status" aria-label="Loading" className="divide-y divide-border">
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="flex items-center gap-4 px-4 py-4">
          {Array.from({ length: cols }, (_, c) => (
            <Skeleton key={c} className={`h-4 ${c === 0 ? 'w-40' : 'flex-1'}`} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  title,
  body,
  action,
  icon = <Inbox className="h-5 w-5" aria-hidden="true" />,
}: {
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center px-6 py-12 text-center">
      <span className="grid h-10 w-10 place-items-center rounded-full bg-muted text-fg-2">
        {icon}
      </span>
      <p className="mt-3 font-medium text-fg">{title}</p>
      {body && <p className="mt-1 max-w-sm text-fg-2">{body}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-center px-6 py-12 text-center">
      <span className="grid h-10 w-10 place-items-center rounded-full bg-danger-soft text-danger">
        <AlertTriangle className="h-5 w-5" aria-hidden="true" />
      </span>
      <p className="mt-3 font-medium text-fg">This didn&apos;t load</p>
      <p className="mt-1 max-w-sm text-fg-2">{message}</p>
      {onRetry && (
        <button className="btn-secondary mt-4" onClick={onRetry}>
          <RotateCw className="h-4 w-4" aria-hidden="true" /> Try again
        </button>
      )}
    </div>
  );
}

/** Loading / error / empty / content, the same way on every page. */
export function Loadable<T>({
  res,
  skeleton,
  empty,
  children,
}: {
  res: { data: T | null; error: string | null; loading: boolean; reload: () => void };
  skeleton: ReactNode;
  empty?: (d: T) => ReactNode | null;
  children: (d: T) => ReactNode;
}) {
  if (res.error && !res.data) return <ErrorState message={res.error} onRetry={res.reload} />;
  if (!res.data) return <>{skeleton}</>;
  const e = empty?.(res.data);
  return <>{e ?? children(res.data)}</>;
}

export function Avatar({
  name,
  size = 'md',
}: {
  name: string | null | undefined;
  size?: 'sm' | 'md' | 'lg';
}) {
  const s = { sm: 'h-7 w-7 text-xs', md: 'h-9 w-9 text-xs', lg: 'h-11 w-11 text-sm' }[size];
  return (
    <span
      aria-hidden="true"
      className={`grid shrink-0 place-items-center rounded-full bg-muted font-semibold text-fg-2 ${s}`}
    >
      {initials(name)}
    </span>
  );
}

/** Segmented control (date range, small toggles). Radio semantics for screen readers. */
export function Segmented<V extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: V;
  options: { value: V; label: string }[];
  onChange: (v: V) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-control bg-muted p-1">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={o.value === value}
          onClick={() => onChange(o.value)}
          className={`h-7 rounded-md px-3 text-base whitespace-nowrap transition-colors ${
            o.value === value
              ? 'bg-surface font-medium text-fg shadow-sm'
              : 'text-fg-2 hover:text-fg'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Underlined tabs with counts (Recovery status tabs). */
export function Tabs<V extends string>({
  label,
  value,
  tabs,
  onChange,
}: {
  label: string;
  value: V;
  tabs: { value: V; label: string; count?: number }[];
  onChange: (v: V) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="-mb-px flex gap-1 overflow-x-auto border-b border-border"
    >
      {tabs.map((t) => {
        const on = t.value === value;
        return (
          <button
            key={t.value}
            role="tab"
            aria-selected={on}
            onClick={() => onChange(t.value)}
            className={`-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 pb-3 pt-1 text-md whitespace-nowrap ${
              on ? 'border-fg font-medium text-fg' : 'border-transparent text-fg-2 hover:text-fg'
            }`}
          >
            {t.label}
            {t.count !== undefined && ' '}
            {t.count !== undefined && (
              <span className="num text-sm text-fg-3">{t.count.toLocaleString('en-US')}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-border bg-subtle px-1.5 py-0.5 font-sans text-xs text-fg-3">
      {children}
    </kbd>
  );
}

/** A labelled value in a small tile (drawer facts: cart, consent). */
export function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: ReactNode;
  tone?: 'good' | 'bad';
}) {
  return (
    <div className="rounded-card bg-subtle p-3">
      <p className="text-sm text-fg-2">{label}</p>
      <p
        className={`num mt-0.5 font-semibold ${tone === 'good' ? 'text-accent-text' : tone === 'bad' ? 'text-danger' : 'text-fg'}`}
      >
        {value}
      </p>
    </div>
  );
}
