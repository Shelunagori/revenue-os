'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ClaimResponse, HumanQueueResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';
import { Clock, Hand, ShoppingBag } from 'lucide-react';
import { Chip, Icon, type Tone } from './ui';
import { contactTime, windowOpen } from '../lib/shopper-time';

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

const REASON: Record<string, [string, Tone]> = {
  cart_above_threshold: ['Big cart', 'green'],
  ai_handoff: ['Asked the AI for a person', 'amber'],
  customer_request: ['Asked for a person', 'amber'],
};

type Task = HumanQueueResponse['tasks'][number];

/** Is the shopper's 9 am-9 pm call window open now? */
export function isOpen(t: Task, now = Date.now()) {
  return (
    now >= Date.parse(t.notBefore) &&
    now < Date.parse(t.notAfter) &&
    windowOpen(t.shopper.timeZone, now)
  );
}

/** "Closes in 3 h" when open; otherwise when it opens, in the shopper's time. */
function windowText(t: Task, now = Date.now()) {
  if (isOpen(t, now)) {
    const h = Math.max(1, Math.round((Date.parse(t.notAfter) - now) / 3_600_000));
    return `Call window closes in ${h} h`;
  }
  const from = now < Date.parse(t.notBefore) ? t.notBefore : new Date(now).toISOString();
  return `Opens ${contactTime(from, t.shopper.timeZone, false)}`;
}

/** Open windows first (closing soonest first), then the ones opening soonest. */
export function sortForClosers(tasks: Task[], now = Date.now()) {
  return [...tasks].sort((a, b) => {
    const oa = isOpen(a, now);
    const ob = isOpen(b, now);
    if (oa !== ob) return oa ? -1 : 1;
    return oa
      ? Date.parse(a.notAfter) - Date.parse(b.notAfter)
      : Date.parse(a.notBefore) - Date.parse(b.notBefore);
  });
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
      <ul className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {sortForClosers(tasks).map((t) => {
          const open = isOpen(t);
          const [reason, tone] = REASON[t.reason] ?? ['Call back', 'grey' as Tone];
          const name = t.shopper.firstName ?? 'Shopper';
          return (
            <li key={t.id} className="card flex flex-col gap-3 text-sm">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-display text-lg font-semibold text-pine">{name}</p>
                  <p className="text-sage">{t.phoneMasked}</p>
                </div>
                <Chip tone={tone}>
                  <Icon of={Hand} className="h-3 w-3" />
                  {reason}
                </Chip>
              </div>
              <div className="flex items-start gap-2">
                <Icon of={ShoppingBag} className="mt-0.5 h-4 w-4 text-moss" />
                <div>
                  <p className="font-semibold tabular-nums">
                    {money(t.totalMinor, t.currency)} cart, {t.shopper.itemCount} item
                    {t.shopper.itemCount === 1 ? '' : 's'}
                  </p>
                  <p className="text-sage">{t.shopper.items.slice(0, 3).join(', ')}</p>
                </div>
              </div>
              <p className="flex items-center gap-2 text-sage">
                <Icon of={Clock} className="h-4 w-4" />
                {windowText(t)}
              </p>
              {t.status === 'pending' && (
                <button
                  onClick={() => claim(t.id)}
                  className={`mt-auto w-full py-3 text-base ${open ? 'btn-primary' : 'btn-quiet'}`}
                  aria-label={`Claim call with ${name}`}
                >
                  Claim
                </button>
              )}
              {t.status === 'in_progress' && (
                <p className="mt-auto rounded-full bg-mist py-3 text-center text-sage">Claimed</p>
              )}
            </li>
          );
        })}
      </ul>

      {claimed && (
        <form onSubmit={save} className="card mt-6 space-y-3 text-sm">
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
