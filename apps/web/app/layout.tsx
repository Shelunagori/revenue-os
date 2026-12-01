import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import { WakeUpPopup } from '../components/WakeUpPopup';
import { AuthProvider } from '../lib/auth';

export const metadata: Metadata = {
  title: 'Revenue OS',
  description: 'Cart-recovery platform layer: ingestion, orchestration, compliance, wallet.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AuthProvider>
          <WakeUpPopup />
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}
