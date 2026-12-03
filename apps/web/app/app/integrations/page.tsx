'use client';

import { Suspense } from 'react';
import { IntegrationsPage } from '../../../components/pages/IntegrationsPage';

export default function P() {
  return (
    <Suspense>
      <IntegrationsPage />
    </Suspense>
  );
}
