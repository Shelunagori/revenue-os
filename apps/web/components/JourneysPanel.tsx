'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { JourneyDetailResponse, JourneyEvent, JourneysResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';
import { streamJourneyEvents } from '../lib/stream';
import { EVENT_ICON, Icon, journeyChip, shopperLine } from './ui';
import { contactTime, shopperTime } from '../lib/shopper-time';

/** Why a step was skipped, in plain words (from the engine's gate reasons). */
const SKIP_REASON: Record<string, string> = {
  no_sms_consent: 'no SMS consent',
  no_voice_consent: 'no consent to calls',
  no_phone: 'no phone number',
  unknown_timezone: "we can't tell their time zone",
  quiet_hours: 'outside 9 am to 9 pm their time',
  wallet_empty: 'wallet empty',
  purchased_before_start: 'they bought before we started',
};

/** Timeline label; a skipped step always says which step and why. */
function eventLabel(e: { type: string; detail: Record<string, unknown> }) {
  if (e.type === 'step_skipped') {
    const step = STEP_LABEL[String(e.detail.step)] ?? 'Step';
    const why = SKIP_REASON[String(e.detail.reason)] ?? String(e.detail.reason ?? 'not allowed');
    return `Skipped ${step.toLowerCase()}: ${why}`;
  }
  return EVENT_LABEL[e.type] ?? e.type;
}

const STEP_LABEL: Record<string, string> = {
  start: 'First text',
  sms1: 'First text',
  voice: 'Call',
  sms2: 'Code text',
  expire: 'Ends',
};
const EVENT_LABEL: Record<string, string> = {
  created: 'Cart abandoned',
  started: 'Journey started',
  holdout: 'Holdout: we stay quiet',
  sms_queued: 'Text queued',
  sms_sent: 'Text sent',
  sms_failed: 'Text failed',
  sms_cancelled: 'Text cancelled',
  sms_deferred_quiet_hours: 'Text waits for 9 am',
  deferred_quiet_hours: 'Waiting for 9 am their time',
  step_skipped: 'Step skipped',
  call_routed: 'Call planned',
  call_dialing: 'Calling',
  call_answered: 'Call answered',
  call_outcome: 'Call ended',
  call_ended: 'Call ended',
  call_voicemail_hangup: 'Voicemail, hung up',
  call_deferred_gap: 'Call waits 30 min after a text',
  call_deferred_quiet_hours: 'Call waits for 9 am',
  call_cancelled: 'Call cancelled',
  discount_issued: 'Code issued',
  link_clicked: 'Opened the cart link',
  reply_received: 'Shopper replied',
  opted_out: 'Shopper opted out',
  human_requested: 'Asked for a person',
  human_claimed: 'Closer took it',
  human_outcome: 'Closer logged the call',
  recovered: 'Bought',
  expired: 'Ended',
  cancelled: 'Bought before we started',
  credit_evaluated: 'Billing checked',
  paused_wallet_empty: 'Paused: wallet empty',
  fast_forwarded: 'Skipped ahead (demo)',
  checkout_merged: 'Another cart merged in',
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

  // A full-story example cart pinned above the live list when none of the latest has one.
  const pinned = useRef<JourneysResponse['journeys'][number] | null>(null);
  const load = useCallback(async () => {
    const journeys = (await api<JourneysResponse>('/journeys?limit=20')).journeys;
    const p = pinned.current;
    setList(p && !journeys.some((j) => j.id === p.id) ? [p, ...journeys] : journeys);
    return journeys;
  }, []);

  // Open a cart with a story on load, so the timeline is never empty.
  useEffect(() => {
    load()
      .then(async (js) => {
        // Prefer a cart with the whole story: a text, a human click and a call; then one we
        // are working on, a recovered one, any contactable one (holdout carts are near-empty).
        const contactable = (j: (typeof js)[number]) => !j.isHoldout && !!j.checkout.phoneMasked;
        const full = (j: (typeof js)[number]) =>
          j.contacts.texts > 0 && j.contacts.clicks > 0 && j.contacts.calls > 0;
        let example = js.find(full);
        if (!example) {
          // none of the latest carts has the whole story yet: pin a recent recovered one
          const done = await api<JourneysResponse>('/journeys?status=recovered&limit=50')
            .then((r) => r.journeys)
            .catch(() => [] as JourneysResponse['journeys']); // optional: fall back below
          example = done.find(full);
          if (example) {
            pinned.current = example;
            setList([example, ...js]);
          }
        }
        const first =
          example ??
          js.find((j) => contactable(j) && j.status === 'active') ??
          js.find((j) => contactable(j) && j.status === 'recovered') ??
          js.find(contactable) ??
          js[0];
        if (first) return open(first.id);
      })
      .catch(() => undefined);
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
      // Typed number wins; otherwise reply as the selected cart's shopper (the server
      // resolves the phone, so the browser never sees it).
      const who = phone.trim()
        ? { phone: phone.trim() }
        : selected
          ? { journeyId: selected }
          : null;
      if (!who) return setNotice('Pick a cart or type a phone number.');
      const r = await api<{ reply: string | null }>('/simulator/inbound', {
        method: 'POST',
        body: JSON.stringify({ ...who, body: reply }),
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

  const current = list.find((j) => j.id === selected);
  return (
    <section className="mt-10 grid gap-6 lg:grid-cols-3">
      <div className="card lg:col-span-2">
        <h2 className="section-title">Recovery journeys</h2>
        <table className="data-table mt-3">
          <thead>
            <tr>
              <th>Shopper</th>
              <th>Cart</th>
              <th>Status</th>
              <th className="hidden sm:table-cell">Next</th>
            </tr>
          </thead>
          <tbody>
            {list.map((j) => (
              <tr
                key={j.id}
                className={`cursor-pointer hover:bg-mist ${selected === j.id ? 'row-selected' : ''}`}
                onClick={() => open(j.id)}
                aria-selected={selected === j.id}
              >
                <td>
                  <span className="font-medium">{shopperLine(j.shopper)}</span>
                  <span className="block text-xs text-sage">{j.checkout.externalId}</span>
                </td>
                <td className="tabular-nums">
                  {money(j.checkout.totalMinor, j.checkout.currency)}
                </td>
                <td>{journeyChip(j.status, j.isHoldout)}</td>
                <td className="hidden text-sage sm:table-cell">
                  {j.nextStep
                    ? `${STEP_LABEL[j.nextStep] ?? j.nextStep} · ${
                        !j.nextStepAt
                          ? ''
                          : j.nextStep === 'expire'
                            ? shopperTime(j.nextStepAt, j.shopper.timeZone)
                            : contactTime(j.nextStepAt, j.shopper.timeZone)
                      }`
                    : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-6">
        <div className="card">
          <h2 className="section-title">Timeline</h2>
          {current && (
            <p className="mt-1 text-sm text-sage">
              {shopperLine(current.shopper)},{' '}
              {money(current.checkout.totalMinor, current.checkout.currency)}
            </p>
          )}
          {!selected && <p className="mt-3 text-sm text-sage">Select a journey.</p>}
          <ol className="mt-4 space-y-3 border-l border-line pl-4 text-sm">
            {events.map((e) => {
              const I = EVENT_ICON[e.type];
              return (
                <li key={e.id} className="relative">
                  <span className="absolute -left-[27px] top-0 grid h-5 w-5 place-items-center rounded-full border border-line bg-white text-moss">
                    {I && <Icon of={I} className="h-3 w-3" />}
                  </span>
                  <span className="block">{eventLabel(e)}</span>
                  <span className="block text-xs text-sage">
                    {shopperTime(e.createdAt, current?.shopper.timeZone ?? null)}
                  </span>
                </li>
              );
            })}
          </ol>
          {selected && (
            <button onClick={fastForward} className="mt-5 btn-quiet">
              Fast-forward next step
            </button>
          )}
        </div>
        <form onSubmit={simulateReply} className="card space-y-3">
          <p className="font-medium text-pine">Reply as the shopper (demo)</p>
          <label className="block text-sm">
            Customer phone
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder={
                current?.checkout.phoneMasked
                  ? `${current.shopper.firstName ?? 'Selected cart'}, ${current.checkout.phoneMasked}`
                  : '+13055550123'
              }
              className="field mt-1 w-full py-1.5"
            />
            <span className="mt-1 block text-xs text-sage">
              Leave empty to reply as the selected cart&apos;s shopper.
            </span>
          </label>
          <label className="block text-sm">
            Customer reply
            <input
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              placeholder="STOP / can I talk to a person?"
              className="field mt-1 w-full py-1.5"
            />
          </label>
          <button className="btn-primary">Send reply</button>
          {notice && <p className="rounded-lg bg-mist p-2 text-sm">{notice}</p>}
        </form>
      </div>
    </section>
  );
}
