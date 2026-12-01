'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { CallDetailResponse, CallsResponse, VoiceTurnResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';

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
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="font-semibold">Calls</h2>
        <ul className="mt-3 space-y-1 text-sm">
          {calls.map((x) => (
            <li key={x.id}>
              <button
                className="flex w-full justify-between text-left hover:text-indigo-700"
                onClick={() => show(x.id)}
              >
                <span>{x.phoneMasked}</span>
                <span className="text-slate-500">
                  {x.mode === 'ai' ? 'AI' : 'closer'} · {x.status}
                  {x.outcome ? ` · ${x.outcome}` : ''}
                </span>
              </button>
            </li>
          ))}
          {calls.length === 0 && <li className="text-slate-500">No calls yet.</li>}
        </ul>
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
        <h2 className="font-semibold">Transcript</h2>
        {!open && <p className="mt-3 text-sm text-slate-500">Select a call.</p>}
        {open && (
          <>
            <ol className="mt-3 space-y-2 text-sm">
              {open.turns.map((t) => (
                <li
                  key={t.seq}
                  className={
                    t.speaker === 'agent'
                      ? 'text-slate-900'
                      : t.speaker === 'customer'
                        ? 'text-indigo-700'
                        : 'italic text-slate-400'
                  }
                >
                  <span className="mr-2 text-xs uppercase text-slate-400">{t.speaker}</span>
                  {t.text}
                </li>
              ))}
            </ol>
            {simulated && (c!.status === 'dialing' || c!.status === 'ringing') && (
              <div className="mt-4 flex gap-2">
                <button
                  onClick={() => act('answer', { answeredBy: 'human' })}
                  className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500"
                >
                  Answer as customer
                </button>
                <button
                  onClick={() => act('answer', { answeredBy: 'machine' })}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50"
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
                  className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
                />
                <button className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500">
                  Say
                </button>
                <button
                  type="button"
                  onClick={() => act('hangup', {})}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50"
                >
                  Hang up
                </button>
              </form>
            )}
          </>
        )}
        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      </div>
    </section>
  );
}
