'use client';

import * as D from '@radix-ui/react-dialog';
import * as M from '@radix-ui/react-dropdown-menu';
import * as P from '@radix-ui/react-popover';
import { Check, ChevronDown, Plus, X } from 'lucide-react';
import type { ReactNode } from 'react';

/** Right-side drawer (Linear/Attio style). Focus is trapped; Esc and the X close it. */
export function Drawer({
  open,
  onClose,
  title,
  description,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <D.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/20 lg:bg-transparent" />
        <D.Content className="fixed inset-y-0 right-0 z-50 flex w-full max-w-[480px] flex-col border-l border-border bg-surface shadow-xl outline-none">
          <div className="flex items-start gap-3 border-b border-border px-5 py-4">
            <div className="min-w-0 flex-1">
              <D.Title className="text-lg font-semibold text-fg">{title}</D.Title>
              {description ? (
                <D.Description className="text-base text-fg-2">{description}</D.Description>
              ) : (
                <D.Description className="sr-only">Details</D.Description>
              )}
            </div>
            <D.Close className="btn-secondary h-9 w-9 px-0" aria-label="Close">
              <X className="h-4 w-4" aria-hidden="true" />
            </D.Close>
          </div>
          <div
            className="flex-1 overflow-y-auto px-5 py-5"
            tabIndex={0}
            role="region"
            aria-label="Details"
          >
            {children}
          </div>
          {footer && <div className="flex gap-3 border-t border-border px-5 py-4">{footer}</div>}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <D.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/30" />
        <D.Content className="fixed left-1/2 top-[12vh] z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 rounded-card border border-border bg-surface p-5 shadow-xl outline-none">
          <D.Title className="text-lg font-semibold text-fg">{title}</D.Title>
          <D.Description className={description ? 'mt-1 text-fg-2' : 'sr-only'}>
            {description ?? title}
          </D.Description>
          <div className="mt-4">{children}</div>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

export function Menu({
  trigger,
  children,
  align = 'end',
  label,
}: {
  trigger: ReactNode;
  children: ReactNode;
  align?: 'start' | 'end';
  label: string;
}) {
  return (
    <M.Root>
      <M.Trigger asChild aria-label={label}>
        {trigger}
      </M.Trigger>
      <M.Portal>
        <M.Content
          align={align}
          sideOffset={6}
          className="z-50 min-w-48 rounded-control border border-border bg-surface p-1 text-base text-fg shadow-lg"
        >
          {children}
        </M.Content>
      </M.Portal>
    </M.Root>
  );
}
export const MenuLabel = ({ children }: { children: ReactNode }) => (
  <M.Label className="px-2 py-1.5 text-sm text-fg-3">{children}</M.Label>
);
export const MenuSeparator = () => <M.Separator className="my-1 h-px bg-border" />;
export function MenuItem({
  children,
  onSelect,
  checked,
}: {
  children: ReactNode;
  onSelect: () => void;
  checked?: boolean;
}) {
  return (
    <M.Item
      onSelect={onSelect}
      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 outline-none data-[highlighted]:bg-muted"
    >
      <span className="w-4">{checked && <Check className="h-4 w-4" aria-hidden="true" />}</span>
      {children}
    </M.Item>
  );
}

/**
 * Stripe-style filter chip: dashed "+ Status" when empty, solid "Status: Recovered ×" when set.
 */
export function FilterChip<V extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: V | undefined;
  options: { value: V; label: string }[];
  onChange: (v: V | undefined) => void;
}) {
  const current = options.find((o) => o.value === value);
  return (
    <P.Root>
      <div
        className={`inline-flex h-9 items-center rounded-control text-base ${
          current ? 'border border-input bg-surface' : 'border border-dashed border-input'
        }`}
      >
        <P.Trigger
          className="inline-flex h-full items-center gap-1.5 px-3 text-fg hover:text-fg"
          aria-label={`Filter by ${label}`}
        >
          {current ? (
            <>
              <span className="text-fg-2">{label}:</span>{' '}
              <span className="font-medium">{current.label}</span>
              <ChevronDown className="h-3.5 w-3.5 text-fg-3" aria-hidden="true" />
            </>
          ) : (
            <>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {label}
            </>
          )}
        </P.Trigger>
        {current && (
          <button
            className="mr-1 grid h-6 w-6 place-items-center rounded text-fg-3 hover:bg-muted hover:text-fg"
            aria-label={`Clear ${label} filter`}
            onClick={() => onChange(undefined)}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      <P.Portal>
        <P.Content
          align="start"
          sideOffset={6}
          className="z-50 min-w-48 rounded-control border border-border bg-surface p-1 shadow-lg"
        >
          <div role="listbox" aria-label={label}>
            {options.map((o) => (
              <P.Close key={o.value} asChild>
                <button
                  role="option"
                  aria-selected={o.value === value}
                  onClick={() => onChange(o.value)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-base text-fg hover:bg-muted"
                >
                  <span className="w-4">
                    {o.value === value && <Check className="h-4 w-4" aria-hidden="true" />}
                  </span>
                  {o.label}
                </button>
              </P.Close>
            ))}
          </div>
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}
