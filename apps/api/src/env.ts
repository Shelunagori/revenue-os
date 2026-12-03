import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default('0.0.0.0'),
  APP_VERSION: z.string().default('0.1.0'),
  // app_user connection (pooled endpoint on Neon). Subject to RLS.
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 chars'),
  JWT_ISSUER: z.string().default('revenue-os'),
  ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(900),
  REFRESH_REUSE_GRACE_SEC: z.coerce.number().int().min(0).max(60).default(10),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:3000')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  TRUST_PROXY: bool.default(false),
  RATE_LIMIT_GLOBAL_PER_MIN: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().positive().default(10),
  // AES-256-GCM key (base64, 32 bytes) for Shopify access tokens + webhook secrets.
  ENCRYPTION_KEY: z
    .string()
    .refine(
      (k) => Buffer.from(k, 'base64').length === 32,
      'ENCRYPTION_KEY must be 32 bytes base64',
    ),
  // Secret pepper for the suppression-list phone hash (HMAC-SHA256). Never rotate casually:
  // existing hashes would stop matching. `openssl rand -base64 48`
  PII_PEPPER: z.string().min(32, 'PII_PEPPER must be at least 32 chars'),
  // Shopify app credentials (Partner dashboard). Empty = Shopify features disabled.
  SHOPIFY_API_KEY: z.string().default(''),
  SHOPIFY_API_SECRET: z.string().default(''),
  SHOPIFY_SCOPES: z.string().default('read_orders,write_orders,read_customers,write_discounts'),
  // Billing API one-time charges in test mode (free on dev stores).
  SHOPIFY_BILLING_TEST: bool.default(true),
  SHOPIFY_API_VERSION: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .default('2026-10'),
  // Public web origin (OAuth redirect_uri + post-install redirect go through the Next proxy).
  APP_URL: z.string().url().default('http://localhost:3000'),
  // Public API origin Shopify should POST webhooks to (Render URL, not via Vercel).
  WEBHOOK_BASE_URL: z.string().url().default('http://localhost:4000'),
  // Public base for tracked recovery links (<base>/r/<token>); defaults to APP_URL (the web
  // origin proxies /r/* to the API). Must be public in production: it goes to shoppers' phones.
  LINK_BASE_URL: z.string().url().optional(),
  // pg-boss: Neon DIRECT (non-pooled) connection. Unset = no worker (enqueue disabled).
  QUEUE_DATABASE_URL: z.string().url().optional(),
  WORKER_ENABLED: bool.default(true),
  // Twilio (trial is fine). Empty = every tenant runs in simulated mode.
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  TWILIO_FROM_NUMBER: z.string().default(''),
  // Global kill switch: force simulated providers for every tenant.
  SIMULATED_MODE_FORCE: bool.default(false),
  // LLM for the AI voice agent (ADR-0006). No key = deterministic fallback agent.
  LLM_PROVIDER: z.enum(['groq', 'cloudflare', 'gemini']).default('groq'),
  LLM_MODEL: z.string().optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(12000).default(6000),
  GROQ_API_KEY: z.string().optional(),
  CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
  CLOUDFLARE_API_TOKEN: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  // Voice (Twilio turn-based speech, ADR-0024)
  VOICE_MAX_TURNS: z.coerce.number().int().min(2).max(20).default(8),
  VOICE_LANGUAGE: z.string().default('en-US'),
  VOICE_TTS: z.string().default('Polly.Joanna'),
  // Real human bridging (agent phone <-> customer) behind a flag (user decision 3).
  HUMAN_BRIDGE_ENABLED: bool.default(false),
  // One-click demo logins (seeded demo accounts only).
  DEMO_LOGIN_ENABLED: bool.default(true),
  // "Reset demo" budget per IP per 10 minutes (re-seeds a whole store).
  DEMO_RESET_PER_10MIN: z.coerce.number().int().min(1).max(1000).default(3),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});
export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.superRefine((e, ctx) => {
    if (e.NODE_ENV !== 'production') return;
    const base = e.LINK_BASE_URL ?? e.APP_URL;
    if (isLocalUrl(base))
      ctx.addIssue({
        code: 'custom',
        path: [e.LINK_BASE_URL ? 'LINK_BASE_URL' : 'APP_URL'],
        message:
          'tracked links need a public base URL in production (set LINK_BASE_URL or APP_URL)',
      });
  }).safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  return parsed.data;
}

/** localhost, loopback or a bare private host: never valid in a link we send to a shopper. */
export function isLocalUrl(url: string): boolean {
  const h = new URL(url).hostname;
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '0.0.0.0' ||
    h === '[::1]' ||
    /^127\./.test(h)
  );
}
