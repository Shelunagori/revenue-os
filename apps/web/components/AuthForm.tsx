'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { ApiError } from '../lib/api';

interface Field {
  name: string;
  label: string;
  type: string;
  autoComplete: string;
  defaultValue?: string;
}

export function AuthForm({
  title,
  fields,
  submitLabel,
  onSubmit,
  footer,
}: {
  title: string;
  fields: Field[];
  submitLabel: string;
  onSubmit: (values: Record<string, string>) => Promise<void>;
  footer?: ReactNode;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handle(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);
    const values = Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<
      string,
      string
    >;
    try {
      await onSubmit(values);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong');
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-4">
      <h1 className="mb-6 text-2xl font-bold">{title}</h1>
      <form
        onSubmit={handle}
        className="flex flex-col gap-4 rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200"
      >
        {fields.map((f) => (
          <label key={f.name} className="flex flex-col gap-1 text-sm font-medium">
            {f.label}
            <input
              name={f.name}
              type={f.type}
              autoComplete={f.autoComplete}
              defaultValue={f.defaultValue}
              required
              className="rounded-lg border border-slate-300 px-3 py-2 font-normal focus:outline-2 focus:outline-indigo-600"
            />
          </label>
        ))}
        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <button
          disabled={pending}
          className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {pending ? 'Please wait…' : submitLabel}
        </button>
      </form>
      {footer && <div className="mt-4 text-sm text-slate-600">{footer}</div>}
    </main>
  );
}
