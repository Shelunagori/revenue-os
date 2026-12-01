'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { SettingsView } from '../../../components/SettingsView';
import { useAuth } from '../../../lib/auth';

function Settings() {
  const { me } = useAuth();
  const params = useSearchParams();
  return (
    <>
      <h1 className="font-display text-4xl font-semibold text-pine">Settings</h1>
      {params.get('shopify') === 'connected' && (
        <p className="mt-4 rounded-lg bg-moss-soft p-3 text-sm text-pine">
          Your Shopify store is connected.
        </p>
      )}
      {params.get('shopify') === 'error' && (
        <p className="mt-4 rounded-lg bg-amber-soft p-3 text-sm text-amber-ink">
          Shopify did not connect ({params.get('reason') ?? 'unknown reason'}). Try again from
          Connections below.
        </p>
      )}
      <SettingsView isDemo={!!me?.user.isDemo} />
    </>
  );
}

export default function SettingsPage() {
  return (
    <Suspense>
      <Settings />
    </Suspense>
  );
}
