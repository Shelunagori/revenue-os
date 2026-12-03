'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { ClaimResponse, HumanQueueResponse } from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { downloadCsv, money, plural } from '../../lib/format';
import { contactTime } from '../../lib/shopper-time';
import { qs, useUrlState } from '../../lib/url-state';
import { useApi } from '../../lib/use-api';
import { Cell, DataTable, RowCard, usePaging, type Column } from '../kit/DataTable';
import { Dialog } from '../kit/overlays';
import { Avatar, Badge, EmptyState, ErrorState, TableSkeleton } from '../kit/primitives';
import { CLOSER_REASON } from '../kit/status';
import { useShell } from '../shell/context';
import { Page } from '../shell/Page';

type Task = HumanQueueResponse['items'][number];
export const OUTCOMES = [
  ['reached_will_buy', 'Reached: will buy'],
  ['reached_not_interested', 'Reached: not interested'],
  ['no_answer', 'No answer'],
  ['voicemail', 'Voicemail'],
  ['do_not_call', 'Do not call (revokes voice consent)'],
  ['wrong_number', 'Wrong number'],
] as const;

/** "Closes in 3 h" when open; otherwise when it opens, in the shopper's time. */
export function windowText(t: Task, now = Date.now()) {
  if (t.windowOpen)
    return `Closes in ${Math.max(1, Math.round((Date.parse(t.notAfter) - now) / 3_600_000))} h`;
  return `Opens ${contactTime(now < Date.parse(t.notBefore) ? t.notBefore : new Date(now).toISOString(), t.shopper.timeZone, false)}`;
}

export function ClosersPage() {
  const url = useUrlState();
  const { refreshCounts } = useShell();
  const sort = url.get('sort') ?? 'window';
  const dir = (url.get('dir') as 'asc' | 'desc') ?? 'asc';
  const [pr, setPr] = useState<HumanQueueResponse | null>(null);
  const paging = usePaging(url, pr);
  const res = useApi<HumanQueueResponse>(
    `/human-queue${qs({ sort: sort === 'window' ? undefined : sort, dir: dir === 'asc' ? undefined : dir, limit: paging.limit, cursor: paging.cursor })}`,
  );
  useEffect(() => setPr(res.data), [res.data]);
  const feat = useApi<{ humanBridge: boolean }>('/settings/features');
  const [claimed, setClaimed] = useState<ClaimResponse | null>(null);
  const [outcome, setOutcome] = useState<string>('reached_will_buy');
  const [notes, setNotes] = useState('');
  const [agentPhone, setAgentPhone] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setMsg(null);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Something went wrong. Try again.');
    }
  };
  const claim = (t: Task) =>
    run(async () =>
      setClaimed(
        await api<ClaimResponse>(`/call-tasks/${t.id}/claim`, { method: 'POST', body: '{}' }),
      ),
    );
  const save = (e: FormEvent) => {
    e.preventDefault();
    return run(async () => {
      await api(`/call-tasks/${claimed!.taskId}/outcome`, {
        method: 'POST',
        body: JSON.stringify({ outcome, ...(notes ? { notes } : {}) }),
      });
      setClaimed(null);
      setNotes('');
      setMsg('Outcome saved.');
      await res.reload();
      refreshCounts();
    });
  };

  const columns: Column<Task>[] = [
    {
      id: 'shopper',
      header: 'Shopper',
      cell: ({ row: { original: t } }) => (
        <span className="flex items-center gap-3">
          <Avatar name={t.shopper.firstName} />
          <Cell.Primary title={t.shopper.firstName ?? 'Shopper'} sub={t.phoneMasked} />
        </span>
      ),
    },
    {
      id: 'reason',
      header: 'Reason',
      meta: { sortKey: 'reason' },
      cell: ({ row: { original: t } }) => {
        const [l, tone] = CLOSER_REASON[t.reason] ?? ['Call back', 'grey' as const];
        return <Badge tone={tone}>{l}</Badge>;
      },
    },
    {
      id: 'cart',
      header: 'Cart',
      meta: { align: 'right', sortKey: 'cart' },
      cell: ({ row: { original: t } }) => (
        <span className="font-semibold">{money(t.totalMinor, t.currency)}</span>
      ),
    },
    {
      id: 'items',
      header: 'Items',
      meta: { sortKey: 'items', hideBelow: 'md', className: 'text-fg-2 max-w-64' },
      cell: ({ row: { original: t } }) => (
        <span className="block truncate" title={t.shopper.items.join(', ')}>
          {plural(t.shopper.itemCount, 'item')} · {t.shopper.items.slice(0, 2).join(', ')}
        </span>
      ),
    },
    {
      id: 'window',
      header: 'Call window',
      meta: { sortKey: 'window' },
      cell: ({ row: { original: t } }) => (
        <span className={t.windowOpen ? 'font-medium text-accent-text' : 'text-fg-2'}>
          {windowText(t)}
        </span>
      ),
    },
    {
      id: 'action',
      header: () => <span className="sr-only">Action</span>,
      meta: { align: 'right' },
      cell: ({ row: { original: t } }) =>
        t.status === 'pending' ? (
          <button
            className={t.windowOpen ? 'btn-primary' : 'btn-secondary'}
            onClick={() => claim(t)}
            aria-label={`Claim call with ${t.shopper.firstName ?? 'shopper'}`}
          >
            Claim
          </button>
        ) : (
          <Badge tone="grey">Claimed</Badge>
        ),
    },
  ];

  const d = res.data;
  return (
    <Page
      title="Closer queue"
      range={false}
      onExport={() =>
        d &&
        downloadCsv('closer-queue.csv', [
          ['shopper', 'reason', 'cart', 'items', 'window'],
          ...d.items.map((t) => [
            t.shopper.firstName,
            CLOSER_REASON[t.reason]?.[0] ?? t.reason,
            (t.totalMinor ?? 0) / 100,
            t.shopper.itemCount,
            windowText(t),
          ]),
        ])
      }
    >
      <p className="mb-4 text-fg-2">
        Big carts and shoppers who asked for a person. Open call windows come first. Claim one to
        see the phone number.
      </p>
      {msg && (
        <p role="status" className="mb-4 rounded-card bg-accent-soft p-3 text-accent-text">
          {msg}
        </p>
      )}
      {err && (
        <p role="alert" className="mb-4 rounded-card bg-warn-soft p-3 text-warn">
          {err}
        </p>
      )}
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
            title="No calls waiting"
            body="When a big cart or a shopper asks for a person, they show up here."
          />
        </div>
      ) : (
        <DataTable
          label="Closer queue"
          columns={columns}
          mobileCard={(t) => {
            const [l, tone] = CLOSER_REASON[t.reason] ?? ['Call back', 'grey' as const];
            return (
              <RowCard
                lead={<Avatar name={t.shopper.firstName} />}
                title={t.shopper.firstName ?? 'Shopper'}
                sub={`${t.phoneMasked} · ${plural(t.shopper.itemCount, 'item')}`}
                value={money(t.totalMinor, t.currency)}
                badge={<Badge tone={tone}>{l}</Badge>}
                meta={
                  <span className={t.windowOpen ? 'font-medium text-accent-text' : ''}>
                    {windowText(t)}
                  </span>
                }
                action={
                  t.status === 'pending' ? (
                    <button
                      className={`${t.windowOpen ? 'btn-primary' : 'btn-secondary'} w-full`}
                      onClick={() => claim(t)}
                      aria-label={`Claim call with ${t.shopper.firstName ?? 'shopper'}`}
                    >
                      Claim
                    </button>
                  ) : (
                    <Badge tone="grey">Claimed</Badge>
                  )
                }
              />
            );
          }}
          rows={d.items}
          getId={(t) => t.id}
          sort={{ key: sort, dir }}
          onSort={(k, nd) =>
            url.set({ sort: k === 'window' ? null : k, dir: nd === 'asc' ? null : nd })
          }
          page={paging.info}
          loading={res.loading}
        />
      )}
      <Dialog
        open={!!claimed}
        onClose={() => setClaimed(null)}
        title="Log the call"
        description={
          claimed
            ? `Call ${claimed.phone} · cart ${money(claimed.cart.totalMinor, claimed.cart.currency)}`
            : undefined
        }
      >
        {claimed && (
          <form onSubmit={save} className="space-y-3">
            {feat.data?.humanBridge && (
              <div className="flex gap-2">
                <label className="sr-only" htmlFor="agentPhone">
                  Your phone
                </label>
                <input
                  id="agentPhone"
                  value={agentPhone}
                  onChange={(e) => setAgentPhone(e.target.value)}
                  placeholder="Your phone, +1…"
                  className="field flex-1"
                />
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() =>
                    run(async () => {
                      await api(`/call-tasks/${claimed.taskId}/bridge`, {
                        method: 'POST',
                        body: JSON.stringify({ agentPhone }),
                      });
                      setMsg('Calling your phone; you will be connected to the customer.');
                    })
                  }
                >
                  Bridge call
                </button>
              </div>
            )}
            <label className="block text-base text-fg">
              Outcome
              <select
                value={outcome}
                onChange={(e) => setOutcome(e.target.value)}
                className="field mt-1 w-full"
              >
                {OUTCOMES.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-base text-fg">
              Notes
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="field mt-1 h-20 w-full py-2"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" onClick={() => setClaimed(null)}>
                Later
              </button>
              <button className="btn-primary">Save outcome</button>
            </div>
          </form>
        )}
      </Dialog>
    </Page>
  );
}
