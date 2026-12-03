'use client';

import { MessageSquare, Phone } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { ConversationDetailResponse, ConversationsResponse } from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { ago, downloadCsv } from '../../lib/format';
import { shopperTime } from '../../lib/shopper-time';
import { qs, useUrlState } from '../../lib/url-state';
import { useApi } from '../../lib/use-api';
import { Pager, usePaging } from '../kit/DataTable';
import { FilterChip } from '../kit/overlays';
import { Avatar, Badge, EmptyState, ErrorState, TableSkeleton } from '../kit/primitives';
import { callLabel, CONVO_OUTCOME, NO_TALK } from '../kit/status';
import { Page } from '../shell/Page';

const CHANNELS = [
  { value: 'sms', label: 'Texts' },
  { value: 'call', label: 'Calls' },
];
const OUTCOMES = Object.entries(CONVO_OUTCOME).map(([value, [label]]) => ({ value, label }));

/** Inbox: texts and calls in one list (left), the thread or transcript (right). */
export function ConversationsPage() {
  const url = useUrlState();
  const [pr, setPr] = useState<ConversationsResponse | null>(null);
  const paging = usePaging(url, pr);
  const base = { range: url.range, channel: url.get('channel'), outcome: url.get('outcome') };
  const res = useApi<ConversationsResponse>(
    `/conversations${qs({ ...base, limit: paging.limit, cursor: paging.cursor })}`,
    { pollMs: 10_000 },
  );
  useEffect(() => setPr(res.data), [res.data]);
  // Open a real conversation first (a reply or a talked call), so the thread shows both sides.
  const items = res.data?.items ?? [];
  const openId =
    url.get('open') ??
    (items.find((c) => c.outcome === 'replied' || c.outcome === 'talked') ?? items[0])?.id ??
    null;
  const d = res.data;

  const exportCsv = async () => {
    const all = await api<ConversationsResponse>(`/conversations${qs({ ...base, limit: 50 })}`);
    downloadCsv(`conversations-${url.range}.csv`, [
      ['checkout', 'shopper', 'channels', 'outcome', 'last_activity', 'texts', 'calls'],
      ...all.items.map((c) => [
        c.checkoutExternalId,
        c.shopper.firstName,
        c.channels.join('+'),
        c.outcome ? CONVO_OUTCOME[c.outcome]![0] : '',
        c.lastAt,
        c.messageCount,
        c.callCount,
      ]),
    ]);
  };

  return (
    <Page title="Conversations" onExport={exportCsv}>
      <div className="flex flex-wrap gap-2">
        <FilterChip
          label="Channel"
          value={url.get('channel')}
          options={CHANNELS}
          onChange={(v) => url.set({ channel: v })}
        />
        <FilterChip
          label="Outcome"
          value={url.get('outcome')}
          options={OUTCOMES}
          onChange={(v) => url.set({ outcome: v })}
        />
      </div>
      <div className="mt-4 grid gap-5 lg:grid-cols-[minmax(320px,2fr)_minmax(0,3fr)]">
        <section className="card overflow-hidden" aria-label="Conversations">
          {res.error && !d ? (
            <ErrorState message={res.error} onRetry={res.reload} />
          ) : !d ? (
            <TableSkeleton cols={2} />
          ) : d.items.length === 0 ? (
            <EmptyState
              title="No conversations"
              body="Texts and calls appear here once shoppers are contacted."
              action={
                <button
                  className="btn-secondary"
                  onClick={() => url.set({ channel: null, outcome: null, range: '90d' })}
                >
                  Show last 90 days
                </button>
              }
            />
          ) : (
            <>
              <ul className="divide-y divide-border">
                {d.items.map((c) => {
                  const oc = c.outcome ? CONVO_OUTCOME[c.outcome] : undefined;
                  const on = c.id === openId;
                  return (
                    <li key={c.id}>
                      <button
                        onClick={() => url.set({ open: c.id }, { keepCursor: true })}
                        aria-current={on}
                        className={`flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-subtle ${on ? 'bg-accent-soft/40' : ''}`}
                      >
                        <Avatar name={c.shopper.firstName} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span className="font-medium text-fg">
                              {c.shopper.firstName ?? 'Shopper'}
                            </span>
                            {c.channels.includes('sms') && (
                              <MessageSquare className="h-3.5 w-3.5 text-fg-3" aria-label="texts" />
                            )}
                            {c.channels.includes('call') && (
                              <Phone className="h-3.5 w-3.5 text-fg-3" aria-label="calls" />
                            )}
                            <span className="num ml-auto text-sm text-fg-3">{ago(c.lastAt)}</span>
                          </span>
                          <span className="block truncate text-base text-fg-2">
                            {c.preview || '—'}
                          </span>
                          {oc && (
                            <span className="mt-1 block">
                              <Badge tone={oc[1]}>{oc[0]}</Badge>
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {paging.info && <Pager page={paging.info} />}
            </>
          )}
        </section>
        <Thread id={openId} onChanged={res.reload} />
      </div>
    </Page>
  );
}

function Thread({ id, onChanged }: { id: string | null; onChanged: () => Promise<void> }) {
  const res = useApi<ConversationDetailResponse>(id ? `/conversations/${id}` : null, {
    pollMs: id ? 4000 : undefined,
  });
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const d = res.data && res.data.conversation.id === id ? res.data : null;
  const tz = d?.conversation.shopper.timeZone ?? null;
  const act = async (callId: string, path: string, body: unknown) => {
    setErr(null);
    try {
      await api(`/simulator/calls/${callId}/${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      await res.reload();
      await onChanged();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed');
    }
  };
  if (!id)
    return (
      <section className="card">
        <EmptyState title="Pick a conversation" />
      </section>
    );
  return (
    <section className="card flex min-h-[480px] flex-col" aria-label="Thread">
      {!d ? (
        res.error ? (
          <ErrorState message={res.error} onRetry={res.reload} />
        ) : (
          <TableSkeleton rows={4} cols={1} />
        )
      ) : (
        <>
          <header className="flex items-center gap-3 border-b border-border px-5 py-4">
            <Avatar name={d.conversation.shopper.firstName} />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-fg">
                {d.conversation.shopper.firstName ?? 'Shopper'}
              </p>
              <p className="text-base text-fg-2">
                Checkout #{d.conversation.checkoutExternalId}
                {tz ? ' · times shown in their time zone' : ''}
              </p>
            </div>
            {d.conversation.outcome && (
              <Badge tone={CONVO_OUTCOME[d.conversation.outcome]![1]}>
                {CONVO_OUTCOME[d.conversation.outcome]![0]}
              </Badge>
            )}
          </header>
          <ol className="flex-1 space-y-4 overflow-y-auto px-5 py-5">
            {d.entries.map((e) =>
              e.kind === 'sms' ? (
                <li key={e.id} className={e.direction === 'out' ? 'mr-10' : 'ml-10'}>
                  <p
                    className={`rounded-card px-4 py-3 ${e.direction === 'out' ? 'border border-border bg-subtle text-fg' : 'bg-info-soft text-fg'}`}
                  >
                    {e.body}
                  </p>
                  <p
                    className={`mt-1 text-sm text-fg-3 ${e.direction === 'in' ? 'text-right' : ''}`}
                  >
                    {e.direction === 'out' ? 'Text' : 'Shopper'} · {shopperTime(e.at, tz)}
                    {e.status === 'failed' ? ' · failed' : ''}
                  </p>
                </li>
              ) : (
                <li key={e.id} className="rounded-card border border-border">
                  <p className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-base">
                    <Phone className="h-4 w-4 text-fg-3" aria-hidden="true" />
                    <span className="font-medium text-fg">
                      {e.mode === 'ai' ? 'AI call' : 'Closer call'}
                    </span>
                    <span className="text-fg-2">
                      · {callLabel(e)} · {shopperTime(e.at, tz)}
                    </span>
                  </p>
                  <div className="space-y-2 px-4 py-3">
                    {e.turns.length === 0 && (
                      <p className="text-fg-2">
                        {NO_TALK[e.outcome ?? ''] ??
                          NO_TALK[e.status] ??
                          'No conversation on this call.'}
                      </p>
                    )}
                    {e.turns.map((t) => (
                      <p
                        key={t.seq}
                        className={
                          t.speaker === 'customer'
                            ? 'ml-8 rounded-card bg-accent-soft px-3 py-2 text-fg'
                            : t.speaker === 'agent'
                              ? 'mr-8 rounded-card bg-subtle px-3 py-2 text-fg'
                              : 'text-sm italic text-fg-2'
                        }
                      >
                        <span className="block text-sm font-medium text-fg-2">
                          {t.speaker === 'agent'
                            ? 'Assistant'
                            : t.speaker === 'customer'
                              ? 'Shopper'
                              : 'Note'}
                        </span>
                        {t.text}
                      </p>
                    ))}
                    {e.provider === 'simulated' &&
                      (e.status === 'dialing' || e.status === 'ringing') && (
                        <div className="flex gap-2 pt-2">
                          <button
                            className="btn-primary"
                            onClick={() => act(e.id, 'answer', { answeredBy: 'human' })}
                          >
                            Answer as customer
                          </button>
                          <button
                            className="btn-secondary"
                            onClick={() => act(e.id, 'answer', { answeredBy: 'machine' })}
                          >
                            Send to voicemail
                          </button>
                        </div>
                      )}
                    {e.provider === 'simulated' && e.status === 'in_progress' && (
                      <form
                        className="flex gap-2 pt-2"
                        onSubmit={async (ev: FormEvent) => {
                          ev.preventDefault();
                          await act(e.id, 'say', { text });
                          setText('');
                        }}
                      >
                        <label className="sr-only" htmlFor="say">
                          Customer says
                        </label>
                        <input
                          id="say"
                          value={text}
                          onChange={(x) => setText(x.target.value)}
                          placeholder="yes, text me the link / stop calling me"
                          className="field flex-1"
                        />
                        <button className="btn-primary">Say</button>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => act(e.id, 'hangup', {})}
                        >
                          Hang up
                        </button>
                      </form>
                    )}
                  </div>
                </li>
              ),
            )}
          </ol>
          {err && (
            <p role="alert" className="px-5 pb-4 text-danger">
              {err}
            </p>
          )}
        </>
      )}
    </section>
  );
}
