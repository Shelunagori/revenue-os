import Link from 'next/link';

export default function Home() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-6 px-4">
      <h1 className="text-4xl font-bold tracking-tight">Revenue OS</h1>
      <p className="text-lg text-slate-600">
        The platform layer for cart recovery at 1,000+ merchants: checkout ingestion, consent-aware
        SMS → AI voice → human orchestration, and a double-entry prepaid wallet.
      </p>
      <div className="flex gap-3">
        <Link
          href="/login"
          className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white hover:bg-indigo-500"
        >
          Log in to the demo
        </Link>
        <Link
          href="/register"
          className="rounded-lg border border-slate-300 px-4 py-2 font-medium hover:bg-white"
        >
          Create a merchant
        </Link>
      </div>
    </main>
  );
}
