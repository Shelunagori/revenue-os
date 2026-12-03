'use client';

import { Suspense } from 'react';
import { AppShell } from '../../components/AppShell';
import { OperatorPage } from '../../components/pages/OperatorPage';

export default function Operator() {
  return (
    <AppShell operator>
      <Suspense>
        <OperatorPage />
      </Suspense>
    </AppShell>
  );
}
