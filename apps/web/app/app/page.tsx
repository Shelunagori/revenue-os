'use client';

import { useEffect, useState } from 'react';
import { OverviewView, type Overview } from '../../components/OverviewView';
import { api } from '../../lib/api';

export default function OverviewPage() {
  const [data, setData] = useState<Overview | null>(null);
  useEffect(() => {
    api<Overview>('/overview')
      .then(setData)
      .catch(() => undefined);
  }, []);
  return data ? <OverviewView data={data} /> : <p className="text-sage">Loading your numbers…</p>;
}
