'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useAuth } from '../../lib/auth';

export default function DashboardPage() {
  const { status, me, logout } = useAuth();
  const router = useRouter();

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
      <p className="mt-8 text-sm text-slate-500">Dashboard metrics arrive in Phase 6.</p>
    </main>
  );
}
