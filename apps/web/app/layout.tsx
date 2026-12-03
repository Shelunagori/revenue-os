import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Inter } from 'next/font/google';
import './globals.css';
import { WakeUpPopup } from '../components/WakeUpPopup';
import { AuthProvider } from '../lib/auth';
import { themeInitScript } from '../lib/theme';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });

export const metadata: Metadata = {
  title: 'Revenue OS: abandoned cart recovery by text and call',
  description:
    'Win back abandoned carts with consent-first texts, AI calls and human closers. Pay only for orders we recover.',
};
export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#F6F7F9' },
    { media: '(prefers-color-scheme: dark)', color: '#0B0D0F' },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={inter.variable} suppressHydrationWarning>
      <head>
        {/* sets data-theme before first paint: no light flash for dark users */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>
        <AuthProvider>
          <WakeUpPopup />
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}
