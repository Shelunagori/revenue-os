'use client';

import { Suspense } from 'react';
import { OverviewPage } from '../../components/pages/OverviewPage';

export default function Overview() {
  return (
    <Suspense>
      <OverviewPage />
    </Suspense>
  );
}
