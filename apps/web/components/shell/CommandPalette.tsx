'use client';

import { Command } from 'cmdk';
import * as D from '@radix-ui/react-dialog';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Receipt, Search, ShoppingCart } from 'lucide-react';
import type { CreditsResponse, JourneysResponse } from '@revenue-os/shared';
import { api } from '../../lib/api';
import { money } from '../../lib/format';
import { qs } from '../../lib/url-state';
import { useNav } from './Sidebar';

/** ⌘K: jump to a page, a shopper/checkout (opens its drawer) or an order. */
export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const router = useRouter();
  const nav = useNav().flat();
  const [q, setQ] = useState('');
  const [carts, setCarts] = useState<JourneysResponse['items']>([]);
  const [orders, setOrders] = useState<CreditsResponse['items']>([]);
  const merchant = nav.some((n) => n.href === '/app/recovery');

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', down);
    return () => window.removeEventListener('keydown', down);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open || !merchant || q.trim().length < 2) {
      setCarts([]);
      setOrders([]);
      return;
    }
    const t = setTimeout(() => {
      void api<JourneysResponse>(`/journeys${qs({ q: q.trim(), range: '90d', limit: 10 })}`)
        .then((r) => setCarts(r.items))
        .catch(() => setCarts([]));
      void api<CreditsResponse>(`/billing/credits${qs({ q: q.trim(), limit: 10 })}`)
        .then((r) => setOrders(r.items))
        .catch(() => setOrders([]));
    }, 200);
    return () => clearTimeout(t);
  }, [q, open, merchant]);

  const go = (href: string) => {
    onOpenChange(false);
    setQ('');
    router.push(href);
  };

  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/30" />
        <D.Content className="fixed left-1/2 top-[12vh] z-50 w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-card border border-border bg-surface shadow-2xl outline-none">
          <D.Title className="sr-only">Search</D.Title>
          <D.Description className="sr-only">Jump to a page, shopper or order</D.Description>
          <Command shouldFilter={false} label="Search">
            <div className="flex items-center gap-2 border-b border-border px-4">
              <Search className="h-4 w-4 text-fg-3" aria-hidden="true" />
              <Command.Input
                value={q}
                onValueChange={setQ}
                placeholder={
                  merchant ? 'Search pages, shoppers, checkout or order #' : 'Search pages'
                }
                className="h-12 flex-1 bg-transparent text-md text-fg outline-none placeholder:text-fg-3"
              />
            </div>
            <Command.List className="max-h-[60vh] overflow-y-auto p-2">
              <Command.Empty className="px-3 py-6 text-center text-fg-2">
                Nothing found.
              </Command.Empty>
              <Command.Group
                heading="Pages"
                className="px-1 text-sm text-fg-3 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
              >
                {nav
                  .filter((n) => !q || n.label.toLowerCase().includes(q.toLowerCase()))
                  .map((n) => (
                    <Item key={n.href} onSelect={() => go(n.href)}>
                      <n.icon className="h-4 w-4 text-fg-3" aria-hidden="true" /> {n.label}
                    </Item>
                  ))}
              </Command.Group>
              {carts.length > 0 && (
                <Command.Group
                  heading="Shoppers"
                  className="px-1 text-sm text-fg-3 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
                >
                  {carts.map((j) => (
                    <Item key={j.id} onSelect={() => go(`/app/recovery?range=90d&open=${j.id}`)}>
                      <ShoppingCart className="h-4 w-4 text-fg-3" aria-hidden="true" />
                      <span className="flex-1">
                        {j.shopper.firstName ?? 'Shopper'} · #{j.checkout.externalId}
                      </span>
                      <span className="num text-fg-2">
                        {money(j.checkout.totalMinor, j.checkout.currency)}
                      </span>
                    </Item>
                  ))}
                </Command.Group>
              )}
              {orders.length > 0 && (
                <Command.Group
                  heading="Orders"
                  className="px-1 text-sm text-fg-3 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
                >
                  {orders.map((o) => (
                    <Item
                      key={o.id}
                      onSelect={() => go(`/app/wallet?q=${encodeURIComponent(o.orderExternalId)}`)}
                    >
                      <Receipt className="h-4 w-4 text-fg-3" aria-hidden="true" />
                      <span className="flex-1">Order #{o.orderExternalId}</span>
                      <span className="num text-fg-2">
                        {money(o.orderAmountMinor, o.orderCurrency)}
                      </span>
                    </Item>
                  ))}
                </Command.Group>
              )}
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

function Item({ children, onSelect }: { children: React.ReactNode; onSelect: () => void }) {
  return (
    <Command.Item
      onSelect={onSelect}
      className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-base text-fg data-[selected=true]:bg-muted"
    >
      {children}
    </Command.Item>
  );
}
