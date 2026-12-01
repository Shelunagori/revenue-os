'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ClaimResponse, HumanQueueResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';

const OUTCOMES = [
  ['reached_will_buy', 'Reached: will buy'],
  ['reached_not_interested', 'Reached: not interested'],
  ['no_answer', 'No answer'],
  ['voicemail', 'Voicemail'],
  ['do_not_call', 'Do not call (revokes voice consent)'],
  ['wrong_number', 'Wrong number'],
] as const;

const money = (minor: number | null, currency: string | null) =>
  minor === null || !currency
    ? '—'
    : new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);

export function HumanQueuePanel() {
  const [tasks, setTasks] = useState<HumanQueueResponse['tasks']>([]);
  const [bridge, setBridge] = useState(false);
  const [claimed, setClaimed] = useState<ClaimResponse | null>(null);
  const [outcome, setOutcome] = useState<string>('reached_will_buy');
  const [notes, setNotes] = useState('');
  const [agentPhone, setAgentPhone] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [q, f] = await Promise.all([
      api<HumanQueueResponse>('/human-queue'),
      api<{ humanBridge: boolean }>('/settings/features'),
    ]);
    setTasks(q.tasks);
    setBridge(f.humanBridge);
  }, []);
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Failed');
    }
  };

  const claim = (id: string) =>
    run(async () =>
      setClaimed(
        await api<ClaimResponse>(`/call-tasks/${id}/claim`, { method: 'POST', body: '{}' }),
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
      await load();
    });
  };

  const connect = () =>
    run(async () => {
      await api(`/call-tasks/${claimed!.taskId}/bridge`, {
        method: 'POST',
        body: JSON.stringify({ agentPhone }),
      });
      setMsg('Calling your phone; you will be connected to the customer.');
    });

  return (
    <section className="mt-10 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <h2 className="font-semibold">Human closer queue</h2>
      {tasks.length === 0 && <p className="mt-3 text-sm text-slate-500">No calls waiting.</p>}
      <ul className="mt-3 space-y-2 text-sm">
        {tasks.map((t) => (
          <li key={t.id} className="flex items-center justify-between gap-2">
            <span>
              {t.phoneMasked} · {money(t.totalMinor, t.currency)} · {t.reason}
              <span className="ml-2 text-slate-500">
                {new Date(t.notBefore).toLocaleTimeString()}–
                {new Date(t.notAfter).toLocaleTimeString()}
              </span>
            </span>
            {t.status === 'pending' && (
              <button
                onClick={() => claim(t.id)}
                className="rounded-lg border border-slate-300 px-2 py-1 hover:bg-slate-50"
              >
                Claim
              </button>
            )}
            {t.status === 'in_progress' && <span className="text-slate-500">claimed</span>}
          </li>
        ))}
      </ul>

      {claimed && (
        <form onSubmit={save} className="mt-4 space-y-2 border-t border-slate-100 pt-4 text-sm">
          <p>
            Call <span className="font-mono font-semibold">{claimed.phone}</span> · cart{' '}
            {money(claimed.cart.totalMinor, claimed.cart.currency)}
          </p>
          {bridge && (
            <div className="flex gap-2">
              <label className="sr-only" htmlFor="agentPhone">
                Your phone
              </label>
              <input
                id="agentPhone"
                value={agentPhone}
                onChange={(e) => setAgentPhone(e.target.value)}
                placeholder="+49..."
                className="rounded-lg border border-slate-300 px-2 py-1"
              />
              <button
                type="button"
                onClick={connect}
                className="rounded-lg border border-slate-300 px-2 py-1 hover:bg-slate-50"
              >
                Bridge call
              </button>
            </div>
          )}
          <label className="block">
            Outcome
            <select
              value={outcome}
              onChange={(e) => setOutcome(e.target.value)}
              className="ml-2 rounded-lg border border-slate-300 px-2 py-1"
            >
              {OUTCOMES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Notes"
            className="w-full rounded-lg border border-slate-300 px-2 py-1"
          />
          <button className="rounded-lg bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500">
            Save outcome
          </button>
        </form>
      )}
      {msg && <p className="mt-3 rounded bg-slate-50 p-2 text-sm">{msg}</p>}
    </section>
  );
}
