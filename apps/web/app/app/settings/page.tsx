'use client';

import { Suspense } from 'react';
import { SettingsPage } from '../../../components/pages/SettingsPage';

export default function P() {
  return (
    <Suspense>
      <SettingsPage />
    </Suspense>
  );
}
