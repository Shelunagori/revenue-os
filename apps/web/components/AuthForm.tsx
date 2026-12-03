'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { ApiError } from '../lib/api';
import { Logo } from './shell/Logo';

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
      <div className="mb-6">
        <Logo />
      </div>
      <h1 className="mb-6 text-xl font-semibold text-fg">{title}</h1>
      <form onSubmit={handle} className="card flex flex-col gap-4 p-6">
        {fields.map((f) => (
          <label key={f.name} className="flex flex-col gap-1.5 text-sm font-medium text-fg">
            {f.label}
            <input
              name={f.name}
              type={f.type}
              autoComplete={f.autoComplete}
              defaultValue={f.defaultValue}
              required
              className="field font-normal"
            />
          </label>
        ))}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <button disabled={pending} className="btn-primary">
          {pending ? 'Please wait…' : submitLabel}
        </button>
      </form>
      {footer && <div className="mt-4 flex flex-col gap-2 text-sm text-fg-2">{footer}</div>}
    </main>
  );
}
