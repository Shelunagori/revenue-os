'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { DemoButtons } from '../components/DemoButtons';
import { useAuth } from '../lib/auth';

// The hero shows the product's characteristic thing: one cart being won back, step by step.
const JOURNEY = [
  ['30 minutes', 'A text with a link back to their cart.', 'Only if they agreed to texts.'],
  [
    '2 hours',
    'A friendly call, by an AI assistant that says it is one, or by a person for big carts.',
    'Only between 9 am and 9 pm their time.',
  ],
  [
    '24 hours',
    'A one-time 10% code, if they still have not bought.',
    'They can reply STOP at any time.',
  ],
  [
    '72 hours',
    'We count what came back and charge only for orders we earned.',
    '1 in 10 shoppers is never contacted, so you can see the real lift.',
  ],
] as const;

export default function Home() {
  const router = useRouter();
  const { refresh } = useAuth();
  return (
    <main className="mx-auto max-w-5xl px-5 pb-20 pt-8 sm:px-8">
      <header className="flex items-center justify-between">
        <span className="font-display text-xl font-semibold text-pine">Revenue OS</span>
        <Link href="/login" className="text-sm text-sage hover:text-pine">
          Log in
        </Link>
      </header>

      <div className="mt-16 grid gap-14 lg:grid-cols-[1.1fr_1fr] lg:items-start">
        <div>
          <h1 className="font-display text-5xl font-semibold leading-[1.05] tracking-tight text-pine sm:text-6xl">
            Bring back the shoppers who almost bought.
          </h1>
          <p className="mt-6 max-w-[52ch] text-lg text-sage">
            Texts, calls and a last-chance code, sent with consent and at polite hours. You pay a
            share of the orders we recover, from a prepaid wallet you top up on your Shopify bill.
          </p>
          <div className="mt-8">
            <DemoButtons
              onDone={async (path) => {
                await refresh();
                router.push(path);
              }}
            />
            <p className="mt-3 text-sm text-sage">
              No sign-up. The demo store is full of fictional shoppers and reserved test phone
              numbers.
            </p>
          </div>
        </div>

        <ol className="relative border-l-2 border-moss-soft pl-8">
          {JOURNEY.map(([when, what, rule], i) => (
            <li key={when} className={i ? 'mt-8' : ''}>
              <span
                className="absolute -left-[9px] mt-1.5 h-4 w-4 rounded-full border-2 border-white bg-moss"
                aria-hidden
              />
              <p className="font-display text-2xl font-semibold text-pine">{when}</p>
              <p className="mt-1">{what}</p>
              <p className="mt-1 text-sm text-sage">{rule}</p>
            </li>
          ))}
        </ol>
      </div>
    </main>
  );
}
