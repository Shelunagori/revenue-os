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

const REASON: Record<string, string> = {
  cart_above_threshold: 'Big cart',
  ai_handoff: 'Asked the AI for a person',
  customer_request: 'Asked for a person',
};

/** Hours until the shopper's 9 am-9 pm window closes (or opens), from their own time zone. */
function windowText(notBefore: string, notAfter: string, now = Date.now()) {
  const h = (ms: number) => Math.max(1, Math.round(ms / 3_600_000));
  if (now < Date.parse(notBefore))
    return `call window opens in ${h(Date.parse(notBefore) - now)} h`;
  if (now < Date.parse(notAfter)) return `call window closes in ${h(Date.parse(notAfter) - now)} h`;
  return 'call window closed for today';
}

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
    <section className="mt-10">
      <h2 className="section-title">Human closer queue</h2>
      {tasks.length === 0 && <p className="mt-3 text-sm text-sage">No calls waiting.</p>}
      <ul className="mt-3 space-y-2 text-sm">
        {tasks.map((t) => (
          <li key={t.id} className="flex items-center justify-between gap-2">
            <span>
              <span className="font-medium">{REASON[t.reason] ?? 'Call back'}</span>,{' '}
              {money(t.totalMinor, t.currency)} cart, {t.phoneMasked}
              <span className="ml-2 text-sage">{windowText(t.notBefore, t.notAfter)}</span>
            </span>
            {t.status === 'pending' && (
              <button onClick={() => claim(t.id)} className="btn-quiet">
                Claim
              </button>
            )}
            {t.status === 'in_progress' && <span className="text-sage">claimed</span>}
          </li>
        ))}
      </ul>

      {claimed && (
        <form onSubmit={save} className="mt-4 space-y-2 border-t border-line pt-4 text-sm">
          <p>
            Call <span className="font-semibold">{claimed.phone}</span>, cart{' '}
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
                className="rounded-lg border border-line px-2 py-1"
              />
              <button type="button" onClick={connect} className="btn-quiet">
                Bridge call
              </button>
            </div>
          )}
          <label className="block">
            Outcome
            <select
              value={outcome}
              onChange={(e) => setOutcome(e.target.value)}
              className="ml-2 rounded-lg border border-line px-2 py-1"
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
            className="w-full rounded-lg border border-line px-2 py-1"
          />
          <button className="btn-primary">Save outcome</button>
        </form>
      )}
      {msg && <p className="mt-3 rounded bg-mist p-2 text-sm">{msg}</p>}
    </section>
  );
}
