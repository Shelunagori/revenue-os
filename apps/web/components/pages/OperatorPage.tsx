'use client';

import { Search } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { MerchantRow, MerchantsResponse } from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { count, money, percent } from '../../lib/format';
import { qs } from '../../lib/url-state';
import { Cell, DataTable, RowCard, type Column } from '../kit/DataTable';
import { Drawer } from '../kit/overlays';
import { Badge, Card, EmptyState, Skeleton, TableSkeleton } from '../kit/primitives';
import { Page } from '../shell/Page';

type Detail = Record<string, unknown> & { tenant?: { id: string; name: string } };

/** Operator console: every cross-merchant read states a reason and is audited server-side. */
export function OperatorPage() {
  const [reason, setReason] = useState('');
  const [active, setActive] = useState<string | null>(null); // reason in effect
  const [data, setData] = useState<MerchantsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' }>({
    key: 'revenue',
    dir: 'desc',
  });
  const [cur, setCur] = useState<{ c?: string; p: number }>({ p: 1 });
  const [limit, setLimit] = useState(10);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const ready = reason.trim().length >= 5;

  const fetchPage = async (r: string, o: { c?: string } = {}) => {
    setLoading(true);
    try {
      setData(
        await api<MerchantsResponse>(
          `/platform/merchants${qs({ reason: r, q: q.trim() || undefined, sort: sort.key, dir: sort.dir, limit, cursor: o.c })}`,
        ),
      );
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Could not load merchants');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => {
      setCur({ p: 1 });
      void fetchPage(active);
    }, 250);
    return () => clearTimeout(t);
  }, [q, sort, limit, active]);

  const load = (e?: FormEvent) => {
    e?.preventDefault();
    setMsg(null);
    setActive(reason.trim());
    if (active === reason.trim()) void fetchPage(reason.trim());
  };
  const open = async (m: MerchantRow) => {
    setDetailOpen(true);
    setDetail(null);
    setDetail(
      await api<Detail>(
        `/platform/merchants/${m.tenantId}${qs({ reason: active ?? reason.trim() })}`,
      ),
    );
  };
  const reset = async () => {
    setMsg(null);
    setResetting(true);
    try {
      await api('/platform/demo/reset', {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      if (active) await fetchPage(active);
      setMsg('Demo store reset to its seeded state.');
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Reset failed');
    } finally {
      setResetting(false);
    }
  };

  const columns: Column<MerchantRow>[] = [
    {
      id: 'name',
      header: 'Store',
      meta: { sortKey: 'name' },
      cell: ({ row: { original: m } }) => (
        <span className="flex items-center gap-2">
          <Cell.Primary title={m.name} />
          {m.isDemo && <Badge tone="grey">Demo</Badge>}
        </span>
      ),
    },
    {
      id: 'journeys',
      header: 'Carts',
      meta: { align: 'right', sortKey: 'journeys' },
      cell: ({ row: { original: m } }) => count(m.journeys),
    },
    {
      id: 'recovered',
      header: 'Orders',
      meta: { align: 'right', sortKey: 'recovered' },
      cell: ({ row: { original: m } }) => count(m.recovered),
    },
    {
      id: 'revenue',
      header: 'Recovered',
      meta: { align: 'right', sortKey: 'revenue' },
      cell: ({ row: { original: m } }) => (
        <span className="font-semibold">
          {money(m.recoveredRevenueMinor, m.currency, { whole: true })}
        </span>
      ),
    },
    {
      id: 'rates',
      header: 'Bought (contacted / holdout)',
      meta: { align: 'right', hideBelow: 'md' },
      cell: ({ row: { original: m } }) => `${percent(m.treatedRate)} / ${percent(m.holdoutRate)}`,
    },
    {
      id: 'fees',
      header: 'Fees',
      meta: { align: 'right', hideBelow: 'lg' },
      cell: ({ row: { original: m } }) => money(m.feesMinor, m.currency, { whole: true }),
    },
    {
      id: 'wallet',
      header: 'Wallet',
      meta: { align: 'right', sortKey: 'wallet' },
      cell: ({ row: { original: m } }) => (
        <span className={m.walletMinor < 2000 ? 'text-danger' : ''}>
          {money(m.walletMinor, m.currency)}
        </span>
      ),
    },
  ];

  return (
    <Page title="Merchants" range={false}>
      <Card>
        <form onSubmit={load} className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-base text-fg-2">
            Why are you looking? (saved in the audit log)
            <input
              className="field w-72"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. weekly review"
            />
          </label>
          <button className="btn-primary" disabled={!ready || loading}>
            {loading && !data ? 'Loading…' : 'Show merchants'}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={!ready || resetting}
            onClick={reset}
            aria-busy={resetting}
          >
            {resetting ? 'Resetting the demo store…' : 'Reset demo store'}
          </button>
        </form>
        <p className="mt-3 text-fg-2">
          Each view of merchant data needs a reason and is written to the audit log. Merchant pages
          show totals only, never shopper details.
        </p>
        {msg && (
          <p role="status" className="mt-3 rounded-card bg-accent-soft p-3 text-accent-text">
            {msg}
          </p>
        )}
      </Card>

      {active && (
        <div className="mt-5 grid gap-5">
          <div className="grid gap-5 sm:grid-cols-3">
            {data ? (
              <>
                <Card>
                  <p className="text-fg-2">Recovered for all merchants, last {data.days} days</p>
                  <p className="num mt-2 text-xl font-semibold text-fg">
                    {money(data.totals.recoveredRevenueMinor, data.totals.currency, {
                      whole: true,
                    })}
                  </p>
                </Card>
                <Card>
                  <p className="text-fg-2">Orders</p>
                  <p className="num mt-2 text-xl font-semibold text-fg">
                    {count(data.totals.recovered)}
                  </p>
                  <p className="text-fg-2">across {count(data.totals.merchants)} stores</p>
                </Card>
                <Card>
                  <p className="text-fg-2">Fees earned</p>
                  <p className="num mt-2 text-xl font-semibold text-fg">
                    {money(data.totals.feesMinor, data.totals.currency, { whole: true })}
                  </p>
                </Card>
              </>
            ) : (
              Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-24" />)
            )}
          </div>
          <label className="relative w-full sm:w-80">
            <span className="sr-only">Search stores</span>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-3"
              aria-hidden="true"
            />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search stores"
              className="field w-full pl-9"
            />
          </label>
          {!data ? (
            <div className="card">
              <TableSkeleton />
            </div>
          ) : data.items.length === 0 ? (
            <div className="card">
              <EmptyState title="No stores match" />
            </div>
          ) : (
            <DataTable
              label="Merchants"
              columns={columns}
              mobileCard={(m) => (
                <RowCard
                  title={m.name}
                  value={money(m.recoveredRevenueMinor, m.currency, { whole: true })}
                  sub={`${count(m.journeys)} carts · ${count(m.recovered)} orders · bought ${percent(m.treatedRate)} vs ${percent(m.holdoutRate)} holdout`}
                  badge={m.isDemo ? <Badge tone="grey">Demo</Badge> : undefined}
                  meta={
                    <span className={m.walletMinor < 2000 ? 'text-danger' : ''}>
                      Wallet {money(m.walletMinor, m.currency)}
                    </span>
                  }
                />
              )}
              rows={data.items}
              getId={(m) => m.tenantId}
              sort={sort}
              onSort={(key, dir) => setSort({ key, dir })}
              onRowClick={open}
              loading={loading}
              page={{
                total: data.total,
                limit,
                page: cur.p,
                hasNext: !!data.nextCursor,
                hasPrev: !!data.prevCursor,
                onNext: () => {
                  setCur({ c: data.nextCursor!, p: cur.p + 1 });
                  void fetchPage(active, { c: data.nextCursor! });
                },
                onPrev: () => {
                  const c = cur.p <= 2 ? undefined : data.prevCursor!;
                  setCur({ c, p: cur.p - 1 });
                  void fetchPage(active, { c });
                },
                onLimit: setLimit,
              }}
            />
          )}
        </div>
      )}
      <Drawer
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        title={detail?.tenant?.name ?? 'Loading…'}
        description="Read-only. No customer details are shown here."
      >
        {!detail ? (
          <TableSkeleton rows={3} cols={1} />
        ) : (
          <dl className="space-y-5">
            {(
              [
                ['Journeys by status', detail.journeysByStatus],
                ['Calls', detail.callsByOutcome],
              ] as const
            ).map(([label, v]) => (
              <div key={label}>
                <dt className="text-sm font-semibold uppercase tracking-wide text-fg-2">{label}</dt>
                <dd className="mt-2 flex flex-wrap gap-1.5">
                  {Object.entries((v as Record<string, number>) ?? {}).map(([k, n]) => (
                    <span key={k} className="pill">
                      {k.replace(/_/g, ' ')} {count(n)}
                    </span>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </Drawer>
    </Page>
  );
}
