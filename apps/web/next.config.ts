import type { NextConfig } from 'next';

// The browser only ever talks to this origin; Next proxies to the Render API.
// Same-origin => the refresh cookie is first-party (SameSite=Strict works, no
// third-party-cookie problems). See docs/adr/0003.
const API_URL = process.env.API_URL ?? 'http://localhost:4000';

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@revenue-os/shared'],
  async rewrites() {
    return [
      { source: '/api/health', destination: `${API_URL}/health` },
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
