'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { JourneySettings } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';
import { IntegrationsPanel } from './IntegrationsPanel';

interface Attestation {
  attested: boolean;
  attestedAt: string | null;
  statementVersion: string | null;
  statement: string;
}

// Timings are stored in minutes and shown in hours ("24 hours"); 30 minutes is "0.5 hours".
const FIELDS: [keyof JourneySettings, string, 'hours' | '%'][] = [
  ['sms1DelayMin', 'First text after', 'hours'],
  ['voiceDelayMin', 'Call after', 'hours'],
  ['sms2DelayMin', 'Second text with a code after', 'hours'],
  ['journeyTtlMin', 'Stop and measure after', 'hours'],
  ['discountPercent', 'Discount in the second text', '%'],
  ['holdoutPercent', 'Shoppers we never contact (to measure lift)', '%'],
];

export function SettingsView({ isDemo }: { isDemo: boolean }) {
  const [s, setS] = useState<JourneySettings | null>(null);
  const [fee, setFee] = useState<number | null>(null);
  const [att, setAtt] = useState<Attestation | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    void Promise.all([
      api<JourneySettings>('/settings/journey'),
      api<{ feePercent: number }>('/settings/billing'),
      api<Attestation>('/settings/voice-attestation'),
    ]).then(([j, b, a]) => {
      setS(j);
      setFee(b.feePercent);
      setAtt(a);
    });
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    setMsg(null);
    try {
      await api('/settings/journey', { method: 'PUT', body: JSON.stringify(s) });
      setMsg('Settings saved.');
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Could not save');
    }
  }

  async function attest(accept: boolean) {
    try {
      await api('/settings/voice-attestation', {
        method: 'POST',
        body: JSON.stringify({ accept, statementVersion: 'v1' }),
      });
      setAtt(await api<Attestation>('/settings/voice-attestation'));
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Could not save');
    }
  }

  return (
    <div>
      {isDemo && (
        <p className="rounded-lg bg-amber-soft p-3 text-sm text-amber-ink">
          Changes are turned off in the demo store so it stays the same for every visitor.
        </p>
      )}

      {s && (
        <form onSubmit={save} className="card mt-8">
          <h2 className="section-title">Recovery journey</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            {FIELDS.map(([k, label, unit]) => (
              <label key={k} className="flex flex-col text-sm text-sage">
                {label}
                <span className="mt-1 flex items-center gap-2">
                  {(() => {
                    // Timings: minutes under an hour ("30 minutes"), hours otherwise ("24 hours").
                    const min = Number(s[k]);
                    const inMinutes = unit === 'hours' && min < 60;
                    const factor = unit === 'hours' && !inMinutes ? 60 : 1;
                    const shown =
                      unit === '%' ? '%' : inMinutes ? 'minutes' : min === 60 ? 'hour' : 'hours';
                    return (
                      <>
                        <input
                          type="number"
                          className="field w-28 text-ink"
                          disabled={isDemo}
                          min={0}
                          step={factor === 60 ? 0.5 : 1}
                          value={min / factor}
                          aria-label={`${label} (${shown})`}
                          onChange={(e) =>
                            setS({ ...s, [k]: Math.round(Number(e.target.value) * factor) })
                          }
                        />
                        <span>{shown}</span>
                      </>
                    );
                  })()}
                </span>
              </label>
            ))}
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                disabled={isDemo}
                checked={s.simulatedMode}
                onChange={(e) => setS({ ...s, simulatedMode: e.target.checked })}
              />
              Simulated mode (no real texts or calls)
            </label>
          </div>
          <button className="btn-primary mt-6" disabled={isDemo}>
            Save settings
          </button>
          {msg && <p className="mt-2 text-sm">{msg}</p>}
        </form>
      )}

      {fee !== null && (
        <section className="card mt-6">
          <h2 className="section-title">Our fee</h2>
          <p className="mt-2">
            {fee}% of each order we recover. Recovered means the shopper clicked our link, used our
            code or took our call, and bought within 72 hours.
          </p>
        </section>
      )}

      {att && (
        <section className="card mt-6">
          <h2 className="section-title">Phone calls</h2>
          <p className="mt-2 max-w-prose text-sm">{att.statement}</p>
          <p className="mt-2 text-sm text-sage">
            {att.attested
              ? `Confirmed on ${new Date(att.attestedAt!).toLocaleDateString('en-US')}. Shoppers who agreed to texts can also get calls.`
              : 'Not confirmed: we only text, we never call.'}
          </p>
          <button
            className="btn-quiet mt-3"
            disabled={isDemo}
            onClick={() => attest(!att.attested)}
          >
            {att.attested ? 'Withdraw confirmation' : 'I confirm'}
          </button>
        </section>
      )}

      <section className="card mt-6">
        <h2 className="section-title">Connections</h2>
        <IntegrationsPanel isDemo={isDemo} />
      </section>
    </div>
  );
}
