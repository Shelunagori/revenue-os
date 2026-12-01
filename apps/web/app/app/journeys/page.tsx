'use client';

import { useEffect, useState } from 'react';
import type { JourneysResponse } from '@revenue-os/shared';
import { Headline } from '../../../components/Headline';
import { JourneysPanel } from '../../../components/JourneysPanel';
import { api } from '../../../lib/api';

export default function JourneysPage() {
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    api<JourneysResponse>('/journeys?status=active&limit=200')
      .then((r) => setActive(r.journeys.length))
      .catch(() => undefined);
  }, []);
  return (
    <>
      <Headline
        label="Carts we are working on right now"
        value={active === null ? '…' : active >= 200 ? '200+' : active}
        note="Pick a cart to see every text, click and call. In the demo you can reply as the shopper or skip ahead."
      />
      <JourneysPanel />
    </>
  );
}
