'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { JourneyDetailResponse, JourneyEvent, JourneysResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';
import { streamJourneyEvents } from '../lib/stream';

const STATUS: Record<string, string> = {
  scheduled: 'bg-mist text-slate-700',
  active: 'bg-moss-soft text-pine',
  holdout: 'bg-amber-50 text-amber-700',
  recovered: 'bg-moss-soft text-moss',
  expired: 'bg-mist text-sage',
  opted_out: 'bg-amber-soft text-alert',
  cancelled: 'bg-mist text-sage',
};

const money = (minor: number | null, currency: string | null) =>
  minor === null || !currency
    ? '—'
    : new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);

export function JourneysPanel() {
  const [list, setList] = useState<JourneysResponse['journeys']>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [events, setEvents] = useState<JourneyEvent[]>([]);
  const [phone, setPhone] = useState('');
  const [reply, setReply] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setList((await api<JourneysResponse>('/journeys?limit=20')).journeys);
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  // Live: events for the open journey are appended; the list reloads at most every 3 s.
  useEffect(() => {
    const ctrl = new AbortController();
    let pending: ReturnType<typeof setTimeout> | null = null;
    const reloadSoon = () => {
      pending ??= setTimeout(() => {
        pending = null;
        load().catch(() => undefined);
      }, 3000);
    };
    void streamJourneyEvents((e) => {
      setEvents((prev) =>
        prev.length && prev[0]!.journeyId === e.journeyId && !prev.some((p) => p.id === e.id)
          ? [...prev, e]
          : prev,
      );
      reloadSoon();
    }, ctrl.signal);
    return () => {
      ctrl.abort();
      if (pending) clearTimeout(pending);
    };
  }, [load]);

  async function open(id: string) {
    setSelected(id);
    const d = await api<JourneyDetailResponse>(`/journeys/${id}`);
    setEvents(d.events);
  }

  async function simulateReply(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ reply: string | null }>('/simulator/inbound', {
        method: 'POST',
        body: JSON.stringify({ phone: phone.trim(), body: reply }),
      });
      setNotice(r.reply ?? 'Reply received.');
      setReply('');
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Failed');
    }
  }

  async function fastForward() {
    if (!selected) return;
    try {
      await api(`/simulator/journeys/${selected}/fast-forward`, { method: 'POST', body: '{}' });
      setNotice('Next step scheduled now (quiet hours still apply).');
    } catch (err) {
      setNotice(err instanceof ApiError ? err.message : 'Failed');
    }
  }

  return (
    <section className="mt-10 grid gap-6 lg:grid-cols-3">
      <div className="lg:col-span-2">
        <h2 className="section-title">Recovery journeys</h2>
        <table className="mt-3 w-full text-left text-sm">
          <thead className="text-sage">
            <tr>
              <th className="py-1">Checkout</th>
              <th>Phone</th>
              <th>Cart</th>
              <th>Status</th>
              <th>Next</th>
            </tr>
          </thead>
          <tbody>
            {list.map((j) => (
              <tr
                key={j.id}
                className={`cursor-pointer border-t border-line ${selected === j.id ? 'bg-moss-soft' : ''}`}
                onClick={() => open(j.id)}
              >
                <td className="py-1 font-mono">{j.checkout.externalId}</td>
                <td>{j.checkout.phoneMasked ?? '—'}</td>
                <td>{money(j.checkout.totalMinor, j.checkout.currency)}</td>
                <td>
                  <span className={`rounded px-1.5 py-0.5 text-xs ${STATUS[j.status] ?? ''}`}>
                    {j.isHoldout ? 'holdout' : j.status}
                  </span>
                </td>
                <td className="text-sage">
                  {j.nextStep
                    ? `${j.nextStep} ${j.nextStepAt ? new Date(j.nextStepAt).toLocaleString() : ''}`
                    : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div>
        <h2 className="section-title">Timeline</h2>
        {!selected && <p className="mt-3 text-sm text-sage">Select a journey.</p>}
        <ol className="mt-3 space-y-1 text-sm">
          {events.map((e) => (
            <li key={e.id} className="flex justify-between gap-2">
              <span className="font-mono">{e.type}</span>
              <span className="text-sage">{new Date(e.createdAt).toLocaleTimeString()}</span>
            </li>
          ))}
        </ol>
        {selected && (
          <button onClick={fastForward} className="mt-4 btn-quiet">
            Fast-forward next step
          </button>
        )}
        <form onSubmit={simulateReply} className="mt-4 space-y-2 border-t border-line pt-4">
          <p className="text-xs font-medium uppercase text-sage">Simulator</p>
          <label className="block text-sm">
            Customer phone
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+4915112345678"
              className="mt-1 w-full rounded-lg border border-line px-2 py-1"
            />
          </label>
          <label className="block text-sm">
            Customer reply
            <input
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              placeholder="STOP / can I talk to a person?"
              className="mt-1 w-full rounded-lg border border-line px-2 py-1"
            />
          </label>
          <button className="btn-primary">Send reply</button>
        </form>
        {notice && <p className="mt-3 rounded bg-mist p-2 text-sm">{notice}</p>}
      </div>
    </section>
  );
}
