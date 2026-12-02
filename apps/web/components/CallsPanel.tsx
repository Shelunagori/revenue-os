'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { CallDetailResponse, CallsResponse, VoiceTurnResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';
import { Chip, Icon, OUTCOME_ICON, shopperLine } from './ui';
import { shopperTime } from '../lib/shopper-time';
import { Phone } from 'lucide-react';

const OUTCOME: Record<string, string> = {
  link_sent: 'Talked, sent the cart link',
  discount_sent: 'Talked, sent a discount code',
  handoff: 'Asked for a person',
  not_interested: 'Not interested',
  opted_out: 'Asked us to stop calling',
  voicemail_hangup: 'Voicemail, we hung up',
  will_complete: 'Will complete the order',
  no_decision: 'Talked, no decision',
  error: 'Call failed',
};
const STATUS: Record<string, string> = {
  dialing: 'Dialing',
  ringing: 'Ringing',
  in_progress: 'On the call',
  completed: 'Talked',
  no_answer: 'No answer',
  busy: 'Busy',
  failed: 'Call failed',
  voicemail: 'Voicemail, we hung up',
  cancelled: 'Cancelled',
};
/** A call where the shopper actually talked with us (not voicemail, no answer or a failure). */
export const talked = (c: { status: string; outcome: string | null; turns: number }) =>
  ['completed', 'in_progress'].includes(c.status) &&
  !['voicemail_hangup', 'error'].includes(c.outcome ?? '') &&
  c.turns > 0;

/** One line for calls without a conversation, instead of an empty transcript. */
const NO_TALK: Record<string, string> = {
  no_answer: 'No one picked up. We never leave voicemails, so the journey moves on.',
  voicemail: 'Voicemail answered, so we hung up without leaving a message.',
  voicemail_hangup: 'Voicemail answered, so we hung up without leaving a message.',
  busy: 'The line was busy. The journey moves on to the next step.',
  failed: 'The call could not be placed.',
  error: 'The call could not be placed.',
  cancelled: 'Cancelled before dialing (the shopper bought or opted out first).',
  dialing: 'Dialing…',
  ringing: 'Ringing…',
};

export const callLabel = (c: { status: string; outcome: string | null }) =>
  (c.outcome && OUTCOME[c.outcome]) || STATUS[c.status] || c.status;

/** Calls list + transcript. For simulated calls, the reviewer plays the customer. */
export function CallsPanel() {
  const [calls, setCalls] = useState<CallsResponse['calls']>([]);
  const [open, setOpen] = useState<CallDetailResponse | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => setCalls((await api<CallsResponse>('/calls')).calls), []);
  const show = useCallback(
    async (id: string) => setOpen(await api<CallDetailResponse>(`/calls/${id}`)),
    [],
  );

  useEffect(() => {
    // Open the first call on load, so a transcript is visible straight away.
    api<CallsResponse>('/calls')
      .then((r) => {
        setCalls(r.calls);
        // Open a call where the shopper talked (a good one first), so the transcript tells the story.
        const positive = (c: (typeof r.calls)[number]) =>
          talked(c) && ['link_sent', 'discount_sent', 'will_complete'].includes(c.outcome ?? '');
        const first = r.calls.find(positive) ?? r.calls.find(talked) ?? r.calls[0];
        if (first) return show(first.id);
      })
      .catch(() => undefined);
    const t = setInterval(() => load().catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [load, show]);

  async function act(path: string, body: unknown) {
    if (!open) return;
    setError(null);
    try {
      await api<VoiceTurnResponse | undefined>(`/simulator/calls/${open.call.id}/${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      await show(open.call.id);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Failed');
    }
  }

  async function say(e: FormEvent) {
    e.preventDefault();
    await act('say', { text });
    setText('');
  }

  const c = open?.call;
  const simulated = c?.provider === 'simulated';
  return (
    <section className="mt-10 grid gap-6 lg:grid-cols-3">
      <div className="card">
        <h2 className="section-title">Calls</h2>
        <ul className="mt-3 divide-y divide-line text-sm">
          {calls.map((x) => {
            const [I, tone] = (x.outcome && OUTCOME_ICON[x.outcome]) || [Phone, 'grey' as const];
            return (
              <li key={x.id}>
                <button
                  className={`flex w-full items-start gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-mist ${c?.id === x.id ? 'row-selected' : ''}`}
                  onClick={() => show(x.id)}
                  aria-current={c?.id === x.id}
                >
                  <span className={`chip chip-${tone} mt-0.5 h-7 w-7 justify-center p-0`}>
                    <Icon of={I} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{shopperLine(x.shopper)}</span>
                    <span className="block text-sage">
                      {x.mode === 'ai' ? '' : 'Closer: '}
                      {callLabel(x)}
                    </span>
                  </span>
                  <span className="whitespace-nowrap text-xs text-sage">
                    {new Date(x.createdAt).toLocaleDateString('en-US', {
                      month: 'short',
                      day: 'numeric',
                      ...(x.shopper.timeZone ? { timeZone: x.shopper.timeZone } : {}),
                    })}
                  </span>
                </button>
              </li>
            );
          })}
          {calls.length === 0 && <li className="py-2 text-sage">No calls yet.</li>}
        </ul>
      </div>

      <div className="card lg:col-span-2">
        <h2 className="section-title">Transcript</h2>
        {c && (
          <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-sage">
            {shopperLine(c.shopper)}, {c.phoneMasked},{' '}
            {shopperTime(c.createdAt, c.shopper.timeZone)}
            <Chip tone={(c.outcome && OUTCOME_ICON[c.outcome]?.[1]) || 'grey'}>{callLabel(c)}</Chip>
          </p>
        )}
        {!open && <p className="mt-3 text-sm text-sage">Select a call.</p>}
        {open && (
          <>
            {open.turns.length === 0 && (
              <p className="mt-4 rounded-xl bg-mist px-4 py-3 text-sm text-sage">
                {NO_TALK[c!.outcome ?? ''] ?? NO_TALK[c!.status] ?? 'No conversation on this call.'}
              </p>
            )}
            <ol className="mt-4 space-y-3 text-sm">
              {open.turns.map((t) => (
                <li
                  key={t.seq}
                  className={
                    t.speaker === 'customer'
                      ? 'ml-8 rounded-2xl rounded-tr-sm bg-moss-soft px-3 py-2'
                      : t.speaker === 'agent'
                        ? 'mr-8 rounded-2xl rounded-tl-sm border border-line bg-white px-3 py-2'
                        : 'px-3 text-xs italic text-sage'
                  }
                >
                  <span className="mb-0.5 block text-xs font-medium text-sage">
                    {t.speaker === 'agent'
                      ? 'Assistant'
                      : t.speaker === 'customer'
                        ? 'Shopper'
                        : 'Note'}
                  </span>
                  {t.text}
                </li>
              ))}
            </ol>
            {simulated && (c!.status === 'dialing' || c!.status === 'ringing') && (
              <div className="mt-4 flex gap-2">
                <button
                  onClick={() => act('answer', { answeredBy: 'human' })}
                  className="btn-primary"
                >
                  Answer as customer
                </button>
                <button
                  onClick={() => act('answer', { answeredBy: 'machine' })}
                  className="btn-quiet"
                >
                  Send to voicemail
                </button>
              </div>
            )}
            {simulated && c!.status === 'in_progress' && (
              <form onSubmit={say} className="mt-4 flex gap-2">
                <label className="sr-only" htmlFor="say">
                  Customer says
                </label>
                <input
                  id="say"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="e.g. yes, text me the link / is there a discount? / stop calling me"
                  className="flex-1 rounded-lg border border-line px-3 py-1.5 text-sm"
                />
                <button className="btn-primary">Say</button>
                <button type="button" onClick={() => act('hangup', {})} className="btn-quiet">
                  Hang up
                </button>
              </form>
            )}
          </>
        )}
        {error && <p className="mt-3 text-sm text-alert">{error}</p>}
      </div>
    </section>
  );
}
