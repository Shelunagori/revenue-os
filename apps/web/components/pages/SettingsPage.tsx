'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { JourneySettings } from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { useApi } from '../../lib/use-api';
import { Card, ErrorState, Skeleton } from '../kit/primitives';
import { useShell } from '../shell/context';
import { Page } from '../shell/Page';

interface Attestation {
  attested: boolean;
  attestedAt: string | null;
  statementVersion: string | null;
  statement: string;
}
type Field = [keyof JourneySettings, string, 'hours' | '%'];
const TIMING: Field[] = [
  ['sms1DelayMin', 'First text after', 'hours'],
  ['voiceDelayMin', 'Call after', 'hours'],
  ['sms2DelayMin', 'Second text with a code after', 'hours'],
  ['journeyTtlMin', 'Stop and measure after', 'hours'],
];
const OFFER: Field[] = [
  ['discountPercent', 'Discount in the second text', '%'],
  ['holdoutPercent', 'Shoppers we never contact (to measure lift)', '%'],
];

/** Journey settings grouped in cards. Timings stored in minutes, shown in hours (or minutes < 1 h). */
export function SettingsPage() {
  const { me } = useShell();
  const isDemo = !!me.user.isDemo;
  const journey = useApi<JourneySettings>('/settings/journey');
  const fee = useApi<{ feePercent: number }>('/settings/billing');
  const att = useApi<Attestation>('/settings/voice-attestation');
  const [s, setS] = useState<JourneySettings | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => setS(journey.data), [journey.data]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      await api('/settings/journey', { method: 'PUT', body: JSON.stringify(s) });
      setMsg('Settings saved.');
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Could not save');
    }
  };
  const attest = async (accept: boolean) => {
    try {
      await api('/settings/voice-attestation', {
        method: 'POST',
        body: JSON.stringify({ accept, statementVersion: 'v1' }),
      });
      await att.reload();
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Could not save');
    }
  };
  const input = ([k, label, unit]: Field) => {
    const min = Number(s![k]);
    const inMinutes = unit === 'hours' && min < 60;
    const factor = unit === 'hours' && !inMinutes ? 60 : 1;
    const shown = unit === '%' ? '%' : inMinutes ? 'minutes' : min === 60 ? 'hour' : 'hours';
    return (
      <label key={k} className="flex flex-col gap-1 text-base text-fg-2">
        {label}
        <span className="flex items-center gap-2">
          <input
            type="number"
            className="field w-28"
            disabled={isDemo}
            min={0}
            step={factor === 60 ? 0.5 : 1}
            value={min / factor}
            aria-label={`${label} (${shown})`}
            onChange={(e) => setS({ ...s!, [k]: Math.round(Number(e.target.value) * factor) })}
          />
          <span>{shown}</span>
        </span>
      </label>
    );
  };

  return (
    <Page title="Settings" range={false}>
      {isDemo && (
        <p className="mb-5 rounded-card bg-warn-soft p-3 text-warn">
          Changes are turned off in the demo store so it stays the same for every visitor.
        </p>
      )}
      {journey.error && !s ? (
        <div className="card">
          <ErrorState message={journey.error} onRetry={journey.reload} />
        </div>
      ) : !s ? (
        <div className="grid gap-5 lg:grid-cols-2">
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
        </div>
      ) : (
        <form onSubmit={save} className="grid gap-5 lg:grid-cols-2">
          <Card title="Journey timing">
            <p className="mb-4 text-fg-2">
              Every contact also waits for 9 am – 9 pm in the shopper&apos;s time zone.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">{TIMING.map(input)}</div>
          </Card>
          <Card title="Offer and measurement">
            <div className="grid gap-4">{OFFER.map(input)}</div>
          </Card>
          <Card title="Sending">
            <label className="flex items-center gap-2 text-fg">
              <input
                type="checkbox"
                className="h-4 w-4 accent-[var(--accent)]"
                disabled={isDemo}
                checked={s.simulatedMode}
                onChange={(e) => setS({ ...s, simulatedMode: e.target.checked })}
              />
              Simulated mode (no real texts or calls)
            </label>
          </Card>
          <Card title="Our fee">
            {fee.data ? (
              <p className="text-fg">
                {fee.data.feePercent}% of each order we recover. Recovered means the shopper clicked
                our link, used our code or took our call, and bought within 72 hours.
              </p>
            ) : (
              <Skeleton className="h-10" />
            )}
          </Card>
          <div className="flex items-center gap-3 lg:col-span-2">
            <button className="btn-primary" disabled={isDemo}>
              Save settings
            </button>
            {msg && (
              <p role="status" className="text-fg-2">
                {msg}
              </p>
            )}
          </div>
        </form>
      )}
      {att.data && (
        <Card title="Phone calls" className="mt-5">
          <p className="max-w-prose text-fg">{att.data.statement}</p>
          <p className="mt-2 text-fg-2">
            {att.data.attested
              ? `Confirmed on ${new Date(att.data.attestedAt!).toLocaleDateString('en-US')}. Shoppers who agreed to texts can also get calls.`
              : 'Not confirmed: we only text, we never call.'}
          </p>
          <button
            className="btn-secondary mt-3"
            disabled={isDemo}
            onClick={() => attest(!att.data!.attested)}
          >
            {att.data.attested ? 'Withdraw confirmation' : 'I confirm'}
          </button>
        </Card>
      )}
    </Page>
  );
}
