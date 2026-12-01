import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Bricolage_Grotesque, Public_Sans } from 'next/font/google';
import './globals.css';
import { WakeUpPopup } from '../components/WakeUpPopup';
import { AuthProvider } from '../lib/auth';

const display = Bricolage_Grotesque({
  subsets: ['latin'],
  variable: '--font-bricolage',
  weight: ['500', '600', '700'],
});
const body = Public_Sans({ subsets: ['latin'], variable: '--font-public-sans' });

export const metadata: Metadata = {
  title: 'Revenue OS: abandoned cart recovery by text and call',
  description:
    'Win back abandoned carts with consent-first texts, AI calls and human closers. Pay only for orders we recover.',
};
export const viewport: Viewport = { themeColor: '#0e3b2e' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${body.variable}`}>
      <body>
        <AuthProvider>
          <WakeUpPopup />
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}
