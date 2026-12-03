'use client';

import { Search } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type {
  JourneyDetailResponse,
  JourneysResponse,
  JourneySummary,
  JourneyTab,
} from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { downloadCsv, money, plural } from '../../lib/format';
import { contactTime, shopperTime } from '../../lib/shopper-time';
import { qs, useUrlState } from '../../lib/url-state';
import { useApi } from '../../lib/use-api';
import { JourneyDots } from '../kit/charts';
import { Cell, DataTable, RowCard, usePaging, type Column } from '../kit/DataTable';
import { Drawer, FilterChip } from '../kit/overlays';
import {
  Avatar,
  Badge,
  EmptyState,
  ErrorState,
  Stat,
  TableSkeleton,
  Tabs,
} from '../kit/primitives';
import { eventLabel, journeyProgress, STAGE, stageOf, STEP_LABEL } from '../kit/status';
import { useShell } from '../shell/context';
import { Page } from '../shell/Page';

const TABS: { value: JourneyTab; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'waiting_closer', label: 'Waiting on closer' },
  { value: 'recovered', label: 'Recovered' },
  { value: 'holdout', label: 'Holdout' },
  { value: 'stopped', label: 'Stopped' },
];
const CART = [
  { value: '0-5000', label: 'Under $50' },
  { value: '5000-15000', label: '$50–$150' },
  { value: '15000-', label: 'Over $150' },
];
const NEXT = [
  { value: 'sms', label: 'Text' },
  { value: 'voice', label: 'AI call' },
  { value: 'human', label: 'Closer' },
  { value: 'none', label: 'Nothing planned' },
];
const CONSENT = [
  { value: 'sms', label: 'SMS yes' },
  { value: 'voice', label: 'Voice yes' },
  { value: 'none', label: 'No consent' },
];
const STATUS_OPTS = [
  { value: 'active', label: 'Working on it' },
  { value: 'scheduled', label: 'Waiting to start' },
  { value: 'recovered', label: 'Recovered' },
  { value: 'expired', label: 'Ended, no order' },
  { value: 'cancelled', label: 'Bought first' },
  { value: 'opted_out', label: 'Opted out' },
];

/** "AI call · 2:32 PM their time", in the shopper's zone and never inside quiet hours. */
export function nextStepText(j: JourneySummary) {
  const st = stageOf(j);
  if (j.isHoldout)
    return `Measured only · ends ${shopperTime(j.expiresAt, j.shopper.timeZone).replace(/,.*$/, '')}`;
  if (j.status === 'opted_out') return 'Replied STOP · no contact';
  if (j.status === 'recovered') return 'Bought';
  if (st === 'waiting_closer') return 'Closer · claim in Closer queue';
  if (!j.nextStep || !j.nextStepAt) return '—';
  const label =
    j.nextStep === 'voice'
      ? 'AI call'
      : j.nextStep === 'sms2'
        ? 'Code text'
        : (STEP_LABEL[j.nextStep] ?? j.nextStep);
  return `${label} · ${j.nextStep === 'expire' ? shopperTime(j.nextStepAt, j.shopper.timeZone) : contactTime(j.nextStepAt, j.shopper.timeZone)}`;
}

export function RecoveryPage() {
  const url = useUrlState();
  const { refreshCounts } = useShell();
  const tab = (url.get('tab') as JourneyTab) ?? 'all';
  const sort = url.get('sort') ?? 'started';
  const dir = (url.get('dir') as 'asc' | 'desc') ?? 'desc';
  const [minC, maxC] = (url.get('cart') ?? '').split('-');
  const [search, setSearch] = useState(url.get('q') ?? '');
  const base = {
    range: url.range,
    tab: tab === 'all' ? undefined : tab,
    sort: sort === 'started' ? undefined : sort,
    dir: dir === 'desc' ? undefined : dir,
    q: url.get('q'),
    status: url.get('status'),
    minCartMinor: minC || undefined,
    maxCartMinor: maxC || undefined,
    nextStep: url.get('next'),
    consent: url.get('consent'),
  };
  const [pagingRes, setPagingRes] = useState<JourneysResponse | null>(null);
  const paging = usePaging(url, pagingRes);
  const res = useApi<JourneysResponse>(
    `/journeys${qs({ ...base, limit: paging.limit, cursor: paging.cursor })}`,
  );
  useEffect(() => setPagingRes(res.data), [res.data]);
  const openId = url.get('open');

  // debounce search into the URL
  useEffect(() => {
    const t = setTimeout(() => {
      if ((url.get('q') ?? '') !== search.trim()) url.set({ q: search.trim() || null });
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const columns: Column<JourneySummary>[] = [
    {
      id: 'shopper',
      header: 'Shopper',
      cell: ({ row: { original: j } }) => (
        <span className="flex items-center gap-3">
          <Avatar name={j.shopper.firstName} />
          <Cell.Primary
            title={j.shopper.firstName ?? 'Shopper'}
            sub={`#${j.checkout.externalId} · ${plural(j.shopper.itemCount, 'item')}`}
          />
        </span>
      ),
    },
    {
      id: 'cart',
      header: 'Cart',
      meta: { align: 'right', sortKey: 'cart' },
      cell: ({ row: { original: j } }) => (
        <span className="font-semibold">{money(j.checkout.totalMinor, j.checkout.currency)}</span>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      cell: ({ row: { original: j } }) => {
        const [l, t] = STAGE[stageOf(j)];
        return <Badge tone={t}>{l}</Badge>;
      },
    },
    {
      id: 'journey',
      header: 'Journey',
      meta: { hideBelow: 'md' },
      cell: ({ row: { original: j } }) => {
        const n = journeyProgress(j);
        return (
          <JourneyDots
            done={n}
            label={j.isHoldout ? 'Holdout: never contacted' : `${n} of 3 steps done`}
          />
        );
      },
    },
    {
      id: 'next',
      header: 'Next step',
      meta: { sortKey: 'next_step', className: 'text-fg-2' },
      cell: ({ row: { original: j } }) => nextStepText(j),
    },
    {
      id: 'started',
      header: 'Started',
      meta: { sortKey: 'started', hideBelow: 'lg', className: 'text-fg-2' },
      cell: ({ row: { original: j } }) => shopperTime(j.startedAt, j.shopper.timeZone),
    },
  ];

  const exportCsv = async () => {
    const all = await api<JourneysResponse>(`/journeys${qs({ ...base, limit: 50 })}`);
    downloadCsv(`recovery-${url.range}.csv`, [
      ['checkout', 'shopper', 'items', 'cart', 'currency', 'status', 'next_step', 'started'],
      ...all.items.map((j) => [
        j.checkout.externalId,
        j.shopper.firstName,
        j.shopper.itemCount,
        (j.checkout.totalMinor ?? 0) / 100,
        j.checkout.currency,
        STAGE[stageOf(j)][0],
        nextStepText(j),
        j.startedAt,
      ]),
    ]);
  };

  const d = res.data;
  return (
    <Page title="Recovery" onExport={exportCsv}>
      <Tabs
        label="Journey status"
        value={tab}
        tabs={TABS.map((t) => ({ ...t, count: d?.counts[t.value] }))}
        onChange={(v) => url.set({ tab: v === 'all' ? null : v })}
      />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <label className="relative w-full sm:w-80">
          <span className="sr-only">Search shopper or checkout number</span>
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-3"
            aria-hidden="true"
          />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search shopper or checkout #"
            className="field w-full pl-9"
          />
        </label>
        <FilterChip
          label="Status"
          value={url.get('status')}
          options={STATUS_OPTS}
          onChange={(v) => url.set({ status: v })}
        />
        <FilterChip
          label="Cart value"
          value={url.get('cart')}
          options={CART}
          onChange={(v) => url.set({ cart: v })}
        />
        <FilterChip
          label="Next step"
          value={url.get('next')}
          options={NEXT}
          onChange={(v) => url.set({ next: v })}
        />
        <FilterChip
          label="Consent"
          value={url.get('consent')}
          options={CONSENT}
          onChange={(v) => url.set({ consent: v })}
        />
        <span className="ml-auto text-base text-fg-2">
          Times shown in each shopper&apos;s local time
        </span>
      </div>
      <div className="mt-4">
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
              title="No carts match"
              body="Try a longer date range or clear a filter."
              action={
                <button
                  className="btn-secondary"
                  onClick={() =>
                    url.set({
                      status: null,
                      cart: null,
                      next: null,
                      consent: null,
                      q: null,
                      tab: null,
                      range: '90d',
                    })
                  }
                >
                  Clear filters, show 90 days
                </button>
              }
            />
          </div>
        ) : (
          <DataTable
            label="Recovery journeys"
            columns={columns}
            mobileCard={(j) => {
              const [l, t] = STAGE[stageOf(j)];
              return (
                <RowCard
                  lead={<Avatar name={j.shopper.firstName} />}
                  title={j.shopper.firstName ?? 'Shopper'}
                  sub={`#${j.checkout.externalId} · ${plural(j.shopper.itemCount, 'item')}`}
                  value={money(j.checkout.totalMinor, j.checkout.currency)}
                  badge={<Badge tone={t}>{l}</Badge>}
                  meta={nextStepText(j)}
                />
              );
            }}
            rows={d.items}
            getId={(j) => j.id}
            selectable
            sort={{ key: sort, dir }}
            onSort={(k, nd) =>
              url.set({ sort: k === 'started' ? null : k, dir: nd === 'desc' ? null : nd })
            }
            onRowClick={(j) => url.set({ open: j.id }, { keepCursor: true })}
            activeId={openId}
            loading={res.loading}
            page={paging.info}
          />
        )}
      </div>
      <JourneyDrawer
        id={openId ?? null}
        onClose={() => url.set({ open: null }, { keepCursor: true })}
        onChanged={() => {
          void res.reload();
          refreshCounts();
        }}
      />
    </Page>
  );
}

/** Drawer: shopper, cart, consent, the full timeline with the actual texts, demo actions. */
export function JourneyDrawer({
  id,
  onClose,
  onChanged,
}: {
  id: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const res = useApi<JourneyDetailResponse>(id ? `/journeys/${id}` : null, {
    pollMs: id ? 5000 : undefined,
  });
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    setNotice(null);
    setReplying(false);
  }, [id]);
  const d = res.data && res.data.journey.id === id ? res.data : null;
  const j = d?.journey;
  const tz = j?.shopper.timeZone ?? null;

  const fastForward = async () => {
    try {
      await api(`/simulator/journeys/${id}/fast-forward`, { method: 'POST', body: '{}' });
      setNotice('Next step scheduled now (quiet hours still apply).');
      await res.reload();
      onChanged();
    } catch (e) {
      setNotice(e instanceof ApiError ? e.message : 'Failed');
    }
  };
  const preview = async () => {
    try {
      await api(`/simulator/journeys/${id}/preview-window`, { method: 'POST', body: '{}' });
      setNotice(
        'Preview: the next step ran as if it were 9:00 AM their time (simulated, nothing real sent).',
      );
      await res.reload();
      onChanged();
    } catch (e) {
      setNotice(e instanceof ApiError ? e.message : 'Failed');
    }
  };
  const opensAt = d?.nextWindowOpensAt ?? null;
  const sendReply = async (e: FormEvent) => {
    e.preventDefault();
    try {
      // the server resolves the shopper's phone from the journey: the browser never sees it
      const r = await api<{ reply: string | null }>('/simulator/inbound', {
        method: 'POST',
        body: JSON.stringify({ journeyId: id, body: reply }),
      });
      setNotice(r.reply ? `We answered: “${r.reply}”` : 'Reply received.');
      setReply('');
      setReplying(false);
      await res.reload();
      onChanged();
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Failed');
    }
  };

  // timeline: events, with the actual SMS body under each "text sent"
  const outTexts = [...(d?.messages ?? [])].filter((m) => m.direction === 'out');
  const inTexts = [...(d?.messages ?? [])].filter((m) => m.direction === 'in');
  let oi = 0;
  let ii = 0;
  const consentWord = (s: string) => (s === 'granted' ? 'Yes' : s === 'unknown' ? 'Unknown' : 'No');

  return (
    <Drawer
      open={!!id}
      onClose={onClose}
      title={
        j ? (
          <span className="flex items-center gap-3">
            <Avatar name={j.shopper.firstName} size="lg" />
            <span className="min-w-0">
              <span className="block">{j.shopper.firstName ?? 'Shopper'}</span>
            </span>
          </span>
        ) : (
          'Loading…'
        )
      }
      description={
        j
          ? `Checkout #${j.checkout.externalId}${tz ? ` · ${shopperTime(new Date().toISOString(), tz, false).replace(' their time', '')} their time now` : ''}`
          : undefined
      }
      footer={
        j && !j.isHoldout && ['scheduled', 'active'].includes(j.status) ? (
          <>
            {opensAt ? (
              <div className="flex w-full flex-col gap-2">
                <p className="rounded-card bg-warn-soft p-2 text-sm text-warn" role="note">
                  Quiet hours: next step opens {shopperTime(opensAt, tz)}.
                </p>
                <button className="btn-primary" onClick={preview}>
                  Preview at 9:00 AM their time
                </button>
              </div>
            ) : (
              <button className="btn-primary flex-1" onClick={fastForward}>
                Fast-forward step
              </button>
            )}
            <button
              className="btn-secondary flex-1"
              onClick={() => setReplying((r) => !r)}
              aria-expanded={replying}
            >
              Reply as shopper
            </button>
          </>
        ) : undefined
      }
    >
      {res.error && !d ? (
        <ErrorState message={res.error} onRetry={res.reload} />
      ) : !d || !j ? (
        <TableSkeleton rows={4} cols={1} />
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-3 gap-2">
            <Stat label="Cart" value={money(j.checkout.totalMinor, j.checkout.currency)} />
            <Stat
              label="SMS consent"
              value={consentWord(d.consent.sms)}
              tone={d.consent.sms === 'granted' ? 'good' : 'bad'}
            />
            <Stat
              label="Voice consent"
              value={consentWord(d.consent.voice)}
              tone={d.consent.voice === 'granted' ? 'good' : 'bad'}
            />
          </div>
          {j.shopper.items.length > 0 && (
            <ul className="divide-y divide-border rounded-card border border-border">
              {j.shopper.items.map((it, i) => (
                <li key={i} className="px-4 py-3 text-fg">
                  {it}
                </li>
              ))}
            </ul>
          )}
          {j.isHoldout && (
            <p className="rounded-card bg-subtle p-3 text-fg-2">
              Holdout: one in ten carts is never contacted, so we can measure what our texts and
              calls really add.
            </p>
          )}
          {notice && (
            <p role="status" className="rounded-card bg-accent-soft p-3 text-accent-text">
              {notice}
            </p>
          )}
          {replying && (
            <form onSubmit={sendReply} className="space-y-2 rounded-card border border-border p-3">
              <label className="block text-base font-medium text-fg" htmlFor="reply">
                Shopper replies (demo)
              </label>
              <input
                id="reply"
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                placeholder="STOP / can I talk to a person?"
                className="field w-full"
                autoFocus
              />
              <button className="btn-primary">Send reply</button>
            </form>
          )}
          <section>
            <h3 className="text-sm font-semibold uppercase tracking-wide text-fg-2">Journey</h3>
            <ol className="mt-3 space-y-4 border-l border-border pl-5">
              {d.events.map((e) => {
                const text =
                  e.type === 'sms_sent'
                    ? outTexts[oi++]
                    : e.type === 'reply_received'
                      ? inTexts[ii++]
                      : undefined;
                const future = false;
                return (
                  <li key={e.id} className="relative">
                    <span
                      aria-hidden="true"
                      className={`absolute -left-[26px] top-1 h-2.5 w-2.5 rounded-full ${e.type === 'link_clicked' ? 'bg-info' : future ? 'border-2 border-fg bg-surface' : 'bg-fg'}`}
                    />
                    <p className="font-medium text-fg">
                      {eventLabel(e)}
                      {e.count && e.count > 1 ? (
                        <span className="ml-2 text-sm font-normal text-fg-2">{e.count} times</span>
                      ) : null}
                    </p>
                    <p className="text-sm text-fg-2">{shopperTime(e.createdAt, tz)}</p>
                    {text && (
                      <p
                        className={`mt-2 rounded-card p-3 text-fg-2 ${text.direction === 'in' ? 'bg-info-soft' : 'bg-subtle'}`}
                      >
                        {text.body}
                      </p>
                    )}
                  </li>
                );
              })}
              {j.nextStep &&
                j.nextStepAt &&
                !j.isHoldout &&
                ['scheduled', 'active'].includes(j.status) && (
                  <li className="relative">
                    <span
                      aria-hidden="true"
                      className="absolute -left-[27px] top-1 h-3 w-3 rounded-full border-2 border-fg bg-surface"
                    />
                    <p className="font-medium text-fg">
                      {nextStepText(j).split(' · ')[0]} scheduled
                    </p>
                    <p className="text-sm text-fg-2">
                      {contactTime(j.nextStepAt, tz)} · within 9–21 window
                    </p>
                  </li>
                )}
            </ol>
          </section>
        </div>
      )}
    </Drawer>
  );
}
