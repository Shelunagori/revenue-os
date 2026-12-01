'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  HumanQueueResponse,
  JourneyDetailResponse,
  JourneyEvent,
  JourneysResponse,
} from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';
import { streamJourneyEvents } from '../lib/stream';

const STATUS: Record<string, string> = {
  scheduled: 'bg-slate-100 text-slate-700',
  active: 'bg-indigo-50 text-indigo-700',
  holdout: 'bg-amber-50 text-amber-700',
  recovered: 'bg-emerald-50 text-emerald-700',
  expired: 'bg-slate-100 text-slate-500',
  opted_out: 'bg-red-50 text-red-700',
  cancelled: 'bg-slate-100 text-slate-500',
};

const money = (minor: number | null, currency: string | null) =>
  minor === null || !currency
    ? '—'
    : new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);

export function JourneysPanel() {
  const [list, setList] = useState<JourneysResponse['journeys']>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [events, setEvents] = useState<JourneyEvent[]>([]);
  const [queue, setQueue] = useState<HumanQueueResponse['tasks']>([]);
  const [phone, setPhone] = useState('');
  const [reply, setReply] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [j, q] = await Promise.all([
      api<JourneysResponse>('/journeys?limit=20'),
      api<HumanQueueResponse>('/human-queue'),
    ]);
    setList(j.journeys);
    setQueue(q.tasks);
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  // Live: any new event refreshes the list; events for the open journey are appended.
  useEffect(() => {
    const ctrl = new AbortController();
    void streamJourneyEvents((e) => {
      setEvents((prev) =>
        prev.length && prev[0]!.journeyId === e.journeyId && !prev.some((p) => p.id === e.id)
          ? [...prev, e]
          : prev,
      );
      load().catch(() => undefined);
    }, ctrl.signal);
    return () => ctrl.abort();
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
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
        <h2 className="font-semibold">Recovery journeys</h2>
        <table className="mt-3 w-full text-left text-sm">
          <thead className="text-slate-500">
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
                className={`cursor-pointer border-t border-slate-100 ${selected === j.id ? 'bg-indigo-50/50' : ''}`}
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
                <td className="text-slate-500">
                  {j.nextStep
                    ? `${j.nextStep} ${j.nextStepAt ? new Date(j.nextStepAt).toLocaleString() : ''}`
                    : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="font-semibold">Timeline</h2>
        {!selected && <p className="mt-3 text-sm text-slate-500">Select a journey.</p>}
        <ol className="mt-3 space-y-1 text-sm">
          {events.map((e) => (
            <li key={e.id} className="flex justify-between gap-2">
              <span className="font-mono">{e.type}</span>
              <span className="text-slate-500">{new Date(e.createdAt).toLocaleTimeString()}</span>
            </li>
          ))}
        </ol>
        {selected && (
          <button
            onClick={fastForward}
            className="mt-4 rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50"
          >
            Fast-forward next step
          </button>
        )}
        <form onSubmit={simulateReply} className="mt-4 space-y-2 border-t border-slate-100 pt-4">
          <p className="text-xs font-medium uppercase text-slate-500">Simulator</p>
          <label className="block text-sm">
            Customer phone
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+4915112345678"
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1"
            />
          </label>
          <label className="block text-sm">
            Customer reply
            <input
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              placeholder="STOP / can I talk to a person?"
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1"
            />
          </label>
          <button className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500">
            Send reply
          </button>
        </form>
        {notice && <p className="mt-3 rounded bg-slate-50 p-2 text-sm">{notice}</p>}
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-3">
        <h2 className="font-semibold">Human closer queue</h2>
        {queue.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500">No calls waiting.</p>
        ) : (
          <ul className="mt-3 space-y-1 text-sm">
            {queue.map((t) => (
              <li key={t.id} className="flex justify-between">
                <span>
                  {t.phoneMasked} · {money(t.totalMinor, t.currency)} · {t.reason}
                </span>
                <span className="text-slate-500">
                  call between {new Date(t.notBefore).toLocaleTimeString()}–
                  {new Date(t.notAfter).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
