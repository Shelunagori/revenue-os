'use client';

import { useEffect, useState } from 'react';
import type { HumanQueueResponse } from '@revenue-os/shared';
import { Headline } from '../../../components/Headline';
import { HumanQueuePanel } from '../../../components/HumanQueuePanel';
import { api } from '../../../lib/api';

export default function ClosersPage() {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    api<HumanQueueResponse>('/human-queue')
      .then((r) => setN(r.tasks.filter((t) => t.status === 'pending').length))
      .catch(() => undefined);
  }, []);
  return (
    <>
      <Headline
        label="Shoppers waiting for a call from your team"
        value={n === null ? '…' : n}
        note="Big carts and shoppers who asked for a person come here. Claim one to see the phone number."
      />
      <HumanQueuePanel />
    </>
  );
}
