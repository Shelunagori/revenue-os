'use client';

import { Suspense } from 'react';
import { WalletPage } from '../../../components/pages/WalletPage';

export default function P() {
  return (
    <Suspense>
      <WalletPage />
    </Suspense>
  );
}
