'use client';

import type { ReactNode } from 'react';
import { AppShell } from '../../components/AppShell';

export default function MerchantLayout({ children }: { children: ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
