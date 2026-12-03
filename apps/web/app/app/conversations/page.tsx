'use client';

import { Suspense } from 'react';
import { ConversationsPage } from '../../../components/pages/ConversationsPage';

export default function P() {
  return (
    <Suspense>
      <ConversationsPage />
    </Suspense>
  );
}
