'use client';

import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

/** Old URL kept for Shopify OAuth / top-up return redirects. */
function Redirect() {
  const router = useRouter();
  const params = useSearchParams();
  useEffect(() => {
    const q = params.toString();
    const to = params.has('topup')
      ? '/app/wallet'
      : params.has('shopify')
        ? '/app/integrations'
        : '/app';
    router.replace(q ? `${to}?${q}` : to);
  }, [params, router]);
  return null;
}

export default function Dashboard() {
  return (
    <Suspense>
      <Redirect />
    </Suspense>
  );
}
