'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { CallDetailResponse, CallsResponse, VoiceTurnResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';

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
    load().catch(() => undefined);
    const t = setInterval(() => load().catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [load]);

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
      <div>
        <h2 className="section-title">Calls</h2>
        <ul className="mt-3 space-y-1 text-sm">
          {calls.map((x) => (
            <li key={x.id}>
              <button
                className="flex w-full justify-between text-left hover:text-moss"
                onClick={() => show(x.id)}
              >
                <span>{x.phoneMasked}</span>
                <span className="text-sage">
                  {x.mode === 'ai' ? '' : 'Closer: '}
                  {callLabel(x)}
                </span>
              </button>
            </li>
          ))}
          {calls.length === 0 && <li className="text-sage">No calls yet.</li>}
        </ul>
      </div>

      <div className="lg:col-span-2">
        <h2 className="section-title">Transcript</h2>
        {!open && <p className="mt-3 text-sm text-sage">Select a call.</p>}
        {open && (
          <>
            <ol className="mt-3 space-y-2 text-sm">
              {open.turns.map((t) => (
                <li
                  key={t.seq}
                  className={
                    t.speaker === 'agent'
                      ? 'text-ink'
                      : t.speaker === 'customer'
                        ? 'text-moss'
                        : 'italic text-sage'
                  }
                >
                  <span className="mr-2 text-xs text-sage">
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
