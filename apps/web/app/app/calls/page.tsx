'use client';

import { useEffect, useState } from 'react';
import type { CallsResponse } from '@revenue-os/shared';
import { CallsPanel } from '../../../components/CallsPanel';
import { Headline } from '../../../components/Headline';
import { api } from '../../../lib/api';

export default function CallsPage() {
  const [calls, setCalls] = useState<CallsResponse['calls'] | null>(null);
  useEffect(() => {
    api<CallsResponse>('/calls')
      .then((r) => setCalls(r.calls))
      .catch(() => undefined);
  }, []);
  const answered = calls?.filter(
    (c) => c.outcome && !['voicemail_hangup', 'error'].includes(c.outcome),
  ).length;
  return (
    <>
      <Headline
        label="Of the last 50 calls, shoppers who picked up and talked"
        value={calls === null ? '…' : answered}
        note="Every call opens by saying it is an automated assistant. Voicemail is detected and we hang up."
      />
      <CallsPanel />
    </>
  );
}
