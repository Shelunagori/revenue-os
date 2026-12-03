import type { NextConfig } from 'next';

// The browser only ever talks to this origin; Next proxies to the Render API.
// Same-origin => the refresh cookie is first-party (SameSite=Strict works, no
// third-party-cookie problems). See docs/adr/0003.
const API_URL = process.env.API_URL ?? 'http://localhost:4000';

const config: NextConfig = {
  devIndicators: false,
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@revenue-os/shared'],
  // Old routes (before the redesign) keep working for bookmarks and shared links.
  async redirects() {
    return [
      { source: '/app/journeys', destination: '/app/recovery', permanent: false },
      { source: '/app/calls', destination: '/app/conversations', permanent: false },
      { source: '/app/billing', destination: '/app/wallet', permanent: false },
    ];
  },
  async rewrites() {
    return [
      { source: '/api/health', destination: `${API_URL}/health` },
      // Tracked recovery links live on the public web origin (LINK_BASE_URL/APP_URL).
      { source: '/r/:token', destination: `${API_URL}/r/:token` },
      { source: '/api/:path*', destination: `${API_URL}/api/:path*` },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
    ];
  },
};

export default config;
