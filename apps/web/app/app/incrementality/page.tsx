'use client';

import { Suspense } from 'react';
import { IncrementalityPage } from '../../../components/pages/IncrementalityPage';

export default function P() {
  return (
    <Suspense>
      <IncrementalityPage />
    </Suspense>
  );
}
