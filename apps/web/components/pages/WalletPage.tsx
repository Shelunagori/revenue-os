'use client';

import { Suspense, useEffect, useState } from 'react';
import type {
  CreditsResponse,
  LedgerResponse,
  OverviewResponse,
  WalletResponse,
} from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { downloadCsv, money } from '../../lib/format';
import { qs, useUrlState } from '../../lib/url-state';
import { useApi } from '../../lib/use-api';
import { Meter } from '../kit/charts';
import { Cell, DataTable, Pager, usePaging, type Column } from '../kit/DataTable';
import { FilterChip } from '../kit/overlays';
import { Badge, Card, EmptyState, ErrorState, Skeleton, TableSkeleton } from '../kit/primitives';
import { CREDIT_REASON, CREDIT_STATUS } from '../kit/status';
import { LIFT_WINDOW_LABEL, LiftDetail, liftValue } from '../kit/Lift';
import { Page } from '../shell/Page';

type Entry = LedgerResponse['items'][number];
type Credit = CreditsResponse['items'][number];
const KIND: Record<string, [string, 'green' | 'grey' | 'blue']> = {
  topup: ['Top-up', 'green'],
  fee: ['Fee', 'grey'],
  fee_reversal: ['Fee refunded', 'blue'],
};
const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** Wallet: balance + runway, top-up, the ledger (every money movement) and credited orders. */
export function WalletPage({
  navigate = (u: string) => window.location.assign(u),
}: {
  navigate?: (u: string) => void;
}) {
  const wallet = useApi<WalletResponse>('/billing/wallet');
  const ov = useApi<OverviewResponse>('/overview?range=30d');
  const [msg, setMsg] = useState<string | null>(null);
  const [ledgerKey, setLedgerKey] = useState(0);
  const w = wallet.data;
  const runway = ov.data?.kpis.runwayDays ?? null;

  async function topup(amountMajor: number) {
    setMsg(null);
    try {
      const r = await api<{ status: string; confirmationUrl?: string }>('/billing/topups', {
        method: 'POST',
        body: JSON.stringify({ amountMajor }),
      });
      if (r.confirmationUrl) return navigate(r.confirmationUrl); // approve on the Shopify bill
      await wallet.reload();
      setLedgerKey((k) => k + 1);
      setMsg(`Added ${money(amountMajor * 100, w?.currency ?? 'USD', { whole: true })}.`);
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Top-up failed');
    }
  }

  return (
    <Page title="Wallet & billing" range={false}>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <Card title="Balance">
            {wallet.error && !w ? (
              <ErrorState message={wallet.error} onRetry={wallet.reload} />
            ) : !w ? (
              <Skeleton className="h-24" />
            ) : (
              <>
                <p className="num text-xl font-semibold text-fg">
                  {money(w.balanceMinor, w.currency)}
                </p>
                <Meter value={runway === null ? 1 : Math.min(1, runway / 14)} />
                <p className="mt-3 text-fg-2">
                  {w.paused
                    ? `New contacts are paused until you top up.${w.debtMinor > 0 ? ` Debt ${money(w.debtMinor, w.currency)} (fees for shoppers contacted earlier).` : ''}`
                    : runway === null
                      ? 'We take our share of each recovered order from this balance.'
                      : `≈ ${runway} days at the pace of the last 14 days.`}
                </p>
                <div className="mt-5 flex flex-wrap items-center gap-2">
                  <span className="w-full text-sm font-medium text-fg-2">Add funds</span>
                  {[50, 100, 250, 500].map((a) => (
                    <button key={a} onClick={() => topup(a)} className="btn-secondary">
                      ${a}
                    </button>
                  ))}
                </div>
                <p className="mt-3 text-sm text-fg-2">
                  Shopify stores pay on their Shopify bill. Other stores use a simulated top-up in
                  this demo.
                </p>
                {msg && (
                  <p
                    role="status"
                    className="mt-3 rounded-card bg-accent-soft p-3 text-accent-text"
                  >
                    {msg}
                  </p>
                )}
              </>
            )}
          </Card>
          <Card title={`Is it working? · ${LIFT_WINDOW_LABEL}`}>
            {ov.data?.lift ? (
              <>
                <p className="tnum text-xl font-semibold text-fg">{liftValue(ov.data.lift)}</p>
                <p className="text-base text-fg-2">
                  more shoppers bought when we contacted them than in the holdout we left alone
                </p>
                <LiftDetail lift={ov.data.lift} />
              </>
            ) : ov.error ? (
              <p className="text-base text-fg-2">Could not load the lift right now.</p>
            ) : (
              <Skeleton className="h-20" />
            )}
          </Card>
        </div>
        <Suspense>
          <Credits />
        </Suspense>
      </div>
      <div className="mt-5">
        <Suspense>
          <Ledger key={ledgerKey} />
        </Suspense>
      </div>
    </Page>
  );
}

function Ledger() {
  const url = useUrlState();
  const [pr, setPr] = useState<LedgerResponse | null>(null);
  const paging = usePaging(url, pr);
  const kind = url.get('kind');
  const res = useApi<LedgerResponse>(
    `/billing/ledger${qs({ kind, limit: paging.limit, cursor: paging.cursor })}`,
  );
  useEffect(() => setPr(res.data), [res.data]);
  const d = res.data;
  const columns: Column<Entry>[] = [
    {
      id: 'date',
      header: 'Date',
      meta: { className: 'text-fg-2' },
      cell: ({ row: { original: e } }) => day(e.createdAt),
    },
    {
      id: 'type',
      header: 'Type',
      cell: ({ row: { original: e } }) => <Badge tone={KIND[e.kind]![1]}>{KIND[e.kind]![0]}</Badge>,
    },
    {
      id: 'what',
      header: 'Description',
      meta: { hideBelow: 'md', className: 'text-fg-2' },
      cell: ({ row: { original: e } }) => e.description,
    },
    {
      id: 'order',
      header: 'Order',
      cell: ({ row: { original: e } }) => (e.orderExternalId ? `#${e.orderExternalId}` : '—'),
    },
    {
      id: 'amount',
      header: 'Amount',
      meta: { align: 'right' },
      cell: ({ row: { original: e } }) => (
        <span
          className={
            e.walletAmountMinor >= 0 ? 'font-semibold text-accent-text' : 'font-semibold text-fg'
          }
        >
          {e.walletAmountMinor >= 0 ? '+' : '−'}
          {money(Math.abs(e.walletAmountMinor), e.currency)}
        </span>
      ),
    },
    {
      id: 'bal',
      header: 'Balance after',
      meta: { align: 'right', className: 'text-fg-2' },
      cell: ({ row: { original: e } }) => money(e.balanceAfterMinor, e.currency),
    },
  ];
  return (
    <section aria-label="Ledger">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h2 className="section-title">Ledger</h2>
        <FilterChip
          label="Type"
          value={kind}
          options={Object.entries(KIND).map(([value, [label]]) => ({ value, label }))}
          onChange={(v) => url.set({ kind: v })}
        />
        <button
          className="btn-ghost ml-auto"
          onClick={async () => {
            const all = await api<LedgerResponse>(`/billing/ledger${qs({ kind, limit: 50 })}`);
            downloadCsv('ledger.csv', [
              ['date', 'type', 'description', 'order', 'amount', 'balance_after', 'currency'],
              ...all.items.map((e) => [
                e.createdAt,
                e.kind,
                e.description,
                e.orderExternalId,
                e.walletAmountMinor / 100,
                e.balanceAfterMinor / 100,
                e.currency,
              ]),
            ]);
          }}
        >
          Export CSV
        </button>
      </div>
      {res.error && !d ? (
        <div className="card">
          <ErrorState message={res.error} onRetry={res.reload} />
        </div>
      ) : !d ? (
        <div className="card">
          <TableSkeleton />
        </div>
      ) : d.items.length === 0 ? (
        <div className="card">
          <EmptyState
            title="No money movements yet"
            body="Top-ups and fees appear here, each with the balance right after it."
          />
        </div>
      ) : (
        <DataTable
          label="Ledger"
          columns={columns}
          rows={d.items}
          getId={(e) => e.id}
          page={paging.info}
          loading={res.loading}
          minWidth={680}
        />
      )}
    </section>
  );
}

/** Credited orders with the reason (evidence) we were credited. Not-ours hidden by default. */
function Credits() {
  const url = useUrlState();
  const status = url.get('credit') ?? 'credited';
  const [cursor, setCursor] = useState<{ c?: string; p: number }>({ p: 1 });
  useEffect(() => setCursor({ p: 1 }), [status]);
  const res = useApi<CreditsResponse>(
    `/billing/credits${qs({ status: status === 'all' ? undefined : status, q: url.get('q'), limit: 10, cursor: cursor.c })}`,
  );
  const d = res.data;
  return (
    <Card
      title="Orders we were credited for"
      action={
        <FilterChip
          label="Show"
          value={status}
          options={[
            { value: 'credited', label: 'Ours' },
            { value: 'pending', label: 'Checking' },
            { value: 'not_credited', label: 'Not ours' },
            { value: 'all', label: 'All orders' },
          ]}
          onChange={(v) => url.set({ credit: v === 'credited' ? null : v }, { keepCursor: true })}
        />
      }
      pad={false}
    >
      <p className="px-5 text-base text-fg-2">
        Ours means the shopper clicked our link, used our code or took our call, then bought within
        72 hours.
      </p>
      {res.error && !d ? (
        <ErrorState message={res.error} onRetry={res.reload} />
      ) : !d ? (
        <TableSkeleton rows={4} cols={3} />
      ) : d.items.length === 0 ? (
        <EmptyState title="No orders here yet" />
      ) : (
        <>
          <ul className="mt-3 divide-y divide-border border-t border-border">
            {d.items.map((c: Credit) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
                <Cell.Primary
                  title={`Order #${c.orderExternalId}`}
                  sub={c.reasons.map((r) => CREDIT_REASON[r] ?? r).join(', ') || '—'}
                />
                <Badge tone={CREDIT_STATUS[c.status]![1]}>{CREDIT_STATUS[c.status]![0]}</Badge>
                <span className="num ml-auto text-right">
                  <span className="block font-semibold text-fg">
                    {money(c.orderAmountMinor, c.orderCurrency)}
                  </span>
                  <span className="block text-sm text-fg-2">
                    fee {money(c.feeMinor, c.feeCurrency)}
                    {c.reversedFeeMinor > 0
                      ? ` · ${money(c.reversedFeeMinor, c.feeCurrency)} refunded`
                      : ''}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          <Pager
            page={{
              total: d.total,
              limit: 10,
              page: cursor.p,
              hasNext: !!d.nextCursor,
              hasPrev: !!d.prevCursor,
              onNext: () => setCursor({ c: d.nextCursor!, p: cursor.p + 1 }),
              onPrev: () =>
                setCursor({ c: cursor.p <= 2 ? undefined : d.prevCursor!, p: cursor.p - 1 }),
              onLimit: () => undefined,
            }}
          />
        </>
      )}
    </Card>
  );
}
