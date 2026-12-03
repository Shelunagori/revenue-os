'use client';

import { createContext, useContext } from 'react';
import type { MeResponse } from '@revenue-os/shared';

export type ShellState = {
  me: MeResponse;
  operator: boolean;
  simulated: boolean;
  platform: 'Shopify' | 'Webhook' | null;
  counts: { inProgress: number | null; closers: number | null };
  openPalette: () => void;
  refreshCounts: () => void;
};

export const ShellCtx = createContext<ShellState | null>(null);
export function useShell(): ShellState {
  const v = useContext(ShellCtx);
  if (!v) throw new Error('useShell must be used inside AppShell');
  return v;
}
