'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect } from 'react';
import { IntegrationsPanel } from '../../components/IntegrationsPanel';
import { JourneysPanel } from '../../components/JourneysPanel';
import { CallsPanel } from '../../components/CallsPanel';
import { BillingPanel } from '../../components/BillingPanel';
import { HumanQueuePanel } from '../../components/HumanQueuePanel';
import { useAuth } from '../../lib/auth';

function Dashboard() {
  const { status, me, logout } = useAuth();
  const router = useRouter();
  const params = useSearchParams();

  useEffect(() => {
    if (status === 'anonymous') router.replace('/login');
  }, [status, router]);

  if (status !== 'authenticated' || !me) {
    return <main className="p-8 text-slate-500">Loading…</main>;
  }

  return (
    <main className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">{me.tenant?.name ?? 'Platform operator'}</h1>
          <p className="text-sm text-slate-500">
            {me.user.email} · {me.user.role}
          </p>
        </div>
        <button
          onClick={async () => {
            await logout();
            router.push('/login');
          }}
          className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-white"
        >
          Log out
        </button>
      </header>
      <section className="grid gap-4 sm:grid-cols-3">
        {['Recovered revenue', 'Active conversations', 'Wallet balance'].map((label) => (
          <div key={label} className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
            <p className="text-sm text-slate-500">{label}</p>
            <p className="mt-2 text-2xl font-semibold text-slate-300">—</p>
          </div>
        ))}
      </section>
      {params.get('topup') === 'ok' && (
        <p className="mt-6 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">
          Top-up confirmed on your Shopify bill.
        </p>
      )}
      {params.get('topup') && params.get('topup') !== 'ok' && (
        <p className="mt-6 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
          Top-up {params.get('topup')}.
        </p>
      )}
      {params.get('shopify') === 'connected' && (
        <p className="mt-6 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">
          Shopify store connected.
        </p>
      )}
      {params.get('shopify') === 'error' && (
        <p className="mt-6 rounded-lg bg-red-50 p-3 text-sm text-red-800">
          Shopify connection failed ({params.get('reason') ?? 'unknown'}).
        </p>
      )}
      {me.user.role !== 'platform_admin' && (
        <>
          <BillingPanel />
          <JourneysPanel />
          <CallsPanel />
          <HumanQueuePanel />
          <IntegrationsPanel />
        </>
      )}
      <p className="mt-8 text-sm text-slate-500">Dashboard metrics arrive in Phase 6.</p>
    </main>
  );
}

export default function DashboardPage() {
  return (
    <Suspense>
      <Dashboard />
    </Suspense>
  );
}
