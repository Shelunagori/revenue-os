'use client';

import { Suspense } from 'react';
import { ClosersPage } from '../../../components/pages/ClosersPage';

export default function P() {
  return (
    <Suspense>
      <ClosersPage />
    </Suspense>
  );
}
