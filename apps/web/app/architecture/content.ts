// Everything the /architecture page says, in one place so it can be reviewed against the
// repo. No numbers here: measured numbers come only from facts.generated.json.

export const REPO = 'https://github.com/Shelunagori/revenue-os';
export const blob = (path: string) => `${REPO}/blob/main/${path}`;
export const adr = (file: string) => blob(`docs/adr/${file}`);
export const commit = (sha: string) => `${REPO}/commit/${sha}`;

export type Kind = 'llm' | 'authority' | 'compliance' | 'money';

export const KIND: Record<Kind, { label: string; tone: 'blue' | 'grey' | 'amber' | 'green' }> = {
  llm: { label: 'Uses a language model', tone: 'blue' },
  authority: { label: 'Holds authority', tone: 'grey' },
  compliance: { label: 'Compliance gate', tone: 'amber' },
  money: { label: 'Money', tone: 'green' },
};

export type NodeId =
  | 'src'
  | 'ingest'
  | 'worker'
  | 'journey'
  | 'gate'
  | 'providers'
  | 'voice'
  | 'closer'
  | 'attribution'
  | 'ledger'
  | 'lift';

export interface ArchNode {
  id: NodeId;
  title: string;
  detail: string;
  kind?: Kind;
  adr: string;
  /** grid position on desktop: column 0 is outside the tenant boundary */
  col: number;
  row: number;
}

export const NODES: ArchNode[] = [
  {
    id: 'src',
    title: 'Shopify / generic webhook',
    detail: 'Checkouts, orders, refunds',
    adr: adr('0019-shopify-integration.md'),
    col: 0,
    row: 0,
  },
  {
    id: 'ingest',
    title: 'Ingestion',
    detail: 'HMAC on raw body, idempotent inbox',
    kind: 'authority',
    adr: adr('0017-inbox-and-async-processing.md'),
    col: 1,
    row: 0,
  },
  {
    id: 'worker',
    title: 'pg-boss worker',
    detail: 'Queue on Postgres, in the API process',
    adr: adr('0005-queue-pg-boss.md'),
    col: 2,
    row: 0,
  },
  {
    id: 'journey',
    title: 'Journey engine',
    detail: 'State machine, each step once',
    kind: 'authority',
    adr: adr('0021-journey-engine.md'),
    col: 3,
    row: 0,
  },
  {
    id: 'gate',
    title: 'Compliance gate',
    detail: 'Consent ledger, 9–21 their time, STOP, wallet',
    kind: 'compliance',
    adr: adr('0020-consent-ledger.md'),
    col: 4,
    row: 0,
  },
  {
    id: 'providers',
    title: 'Providers',
    detail: 'Twilio SMS / Voice, or Simulated',
    adr: adr('0012-simulated-provider-mode.md'),
    col: 4,
    row: 1,
  },
  {
    id: 'voice',
    title: 'AI voice agent',
    detail: 'The model proposes actions only',
    kind: 'llm',
    adr: adr('0025-ai-agent-guardrails-and-llm.md'),
    col: 3,
    row: 1,
  },
  {
    id: 'closer',
    title: 'Human closer queue',
    detail: 'Claim, then call back',
    kind: 'authority',
    adr: adr('0026-human-closers.md'),
    col: 2,
    row: 1,
  },
  {
    id: 'attribution',
    title: 'Attribution',
    detail: 'Link, code or answered call, 72 h',
    kind: 'money',
    adr: adr('0029-billing-credit-rules-topups-refunds.md'),
    col: 1,
    row: 1,
  },
  {
    id: 'ledger',
    title: 'Wallet ledger',
    detail: 'Double-entry, enforced by Postgres',
    kind: 'money',
    adr: adr('0027-double-entry-wallet-ledger.md'),
    col: 1,
    row: 2,
  },
  {
    id: 'lift',
    title: 'Incrementality',
    detail: 'Holdout group, measured lift',
    kind: 'money',
    adr: adr('0028-incrementality-method.md'),
    col: 2,
    row: 2,
  },
];

/** The base flow, drawn as arrows. */
export const EDGES: [NodeId, NodeId][] = [
  ['src', 'ingest'],
  ['ingest', 'worker'],
  ['worker', 'journey'],
  ['journey', 'gate'],
  ['gate', 'providers'],
  ['providers', 'voice'],
  ['voice', 'closer'],
  ['closer', 'attribution'],
  ['attribution', 'ledger'],
  ['ledger', 'lift'],
];

export interface Step {
  nodes: NodeId[];
  /** an extra connection lit for this step only */
  link?: [NodeId, NodeId];
  text: string;
}
export interface Scenario {
  id: string;
  label: string;
  steps: Step[];
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'recovered',
    label: 'Recovered by text',
    steps: [
      {
        nodes: ['src', 'ingest'],
        text: 'Shopify sends “checkout created”. We check its signature on the raw body and store the event once in the inbox.',
      },
      {
        nodes: ['worker', 'journey', 'gate'],
        text: 'The worker starts a journey. The gate finds text consent, daytime in the shopper’s zone and a funded wallet.',
      },
      {
        nodes: ['gate', 'providers'],
        text: 'One text with a tracked link goes out, recorded once for this journey step.',
      },
      {
        nodes: ['providers', 'attribution'],
        link: ['providers', 'attribution'],
        text: 'The shopper clicks the link. That click is our evidence.',
      },
      {
        nodes: ['src', 'ingest', 'attribution'],
        link: ['ingest', 'attribution'],
        text: 'The order arrives within 72 hours of the click, so the journey is credited.',
      },
      {
        nodes: ['attribution', 'ledger'],
        text: 'The merchant’s fee (15% in the demo store) leaves the wallet as one balanced ledger entry.',
      },
    ],
  },
  {
    id: 'blocked',
    label: 'Blocked at night',
    steps: [
      {
        nodes: ['src', 'ingest', 'worker', 'journey'],
        text: 'A cart is abandoned at 9:15 pm in the shopper’s time zone.',
      },
      {
        nodes: ['journey', 'gate'],
        text: 'The gate sees quiet hours and moves the text to 9:00 am their time. Nothing is sent.',
      },
      {
        nodes: ['gate'],
        text: 'With no consent for the channel, or no way to know their time zone, there is no contact at all.',
      },
      {
        nodes: ['gate', 'providers'],
        text: 'At 9:00 am, consent and the clock are checked again just before the text is sent.',
      },
    ],
  },
  {
    id: 'handoff',
    label: 'AI call to a person',
    steps: [
      {
        nodes: ['journey', 'gate'],
        text: 'The gate allows a call: voice consent, daytime for the shopper, funded wallet.',
      },
      {
        nodes: ['gate', 'providers', 'voice'],
        text: 'The call opens with a fixed line saying it is an automated assistant. The model never writes it.',
      },
      {
        nodes: ['voice'],
        text: 'The shopper asks for a person. A fixed rule hands off without asking the model.',
      },
      {
        nodes: ['voice', 'closer'],
        text: 'A callback task joins the closer queue. A closer claims it and only then sees the full phone number.',
      },
      {
        nodes: ['closer', 'attribution'],
        text: 'The closer calls back. An answered call counts as evidence if an order follows within 72 hours.',
      },
    ],
  },
  {
    id: 'stop',
    label: 'Shopper replies STOP',
    steps: [
      {
        nodes: ['providers'],
        text: 'The shopper replies STOP. We check Twilio’s signature on the reply.',
      },
      {
        nodes: ['providers', 'gate'],
        link: ['providers', 'gate'],
        text: 'A revoke for text and voice is written to the consent ledger.',
      },
      {
        nodes: ['journey', 'gate'],
        text: 'Active journeys end. Anything already queued is cancelled by the check at send time.',
      },
      {
        nodes: ['providers'],
        text: 'One confirmation text goes out. The same reply arriving twice is handled once.',
      },
    ],
  },
  {
    id: 'holdout',
    label: 'Holdout',
    steps: [
      {
        nodes: ['worker', 'journey'],
        text: 'The new journey is put in the holdout group, a percentage each store sets.',
      },
      {
        nodes: ['journey', 'lift'],
        link: ['journey', 'lift'],
        text: 'It is never contacted, but every event on it is still tracked.',
      },
      {
        nodes: ['src', 'ingest', 'lift'],
        link: ['ingest', 'lift'],
        text: 'Its orders are compared with contacted journeys to measure lift. It is never billed.',
      },
    ],
  },
];

export interface Guarantee {
  title: string;
  claim: string;
  tests: { file: string; name: string }[];
}

export const GUARANTEES: Guarantee[] = [
  {
    title: 'The ledger always balances',
    claim:
      'Postgres itself rejects an unbalanced entry, an edit, a delete or a direct balance change.',
    tests: [
      {
        file: 'apps/api/test/billing.test.ts',
        name: 'the database rejects unbalanced entries, edits, deletes and direct balance changes',
      },
    ],
  },
  {
    title: 'Tenants are isolated by the database',
    claim:
      'Row-level security stops cross-tenant reads and writes, even for a platform admin on normal tables.',
    tests: [
      {
        file: 'apps/api/test/rls.test.ts',
        name: 'tenant A cannot update tenant B rows (silently 0 rows)',
      },
      {
        file: 'apps/api/test/rls-orchestration.test.ts',
        name: 'ledger, credits, links, refunds and top-ups are tenant-isolated; queue_user and other tenants see nothing',
      },
      {
        file: 'apps/api/test/platform.test.ts',
        name: 'RLS: platform_admin gets NO cross-tenant visibility on normal tables',
      },
    ],
  },
  {
    title: 'Each step is sent at most once',
    claim: 'A journey step runs once even when the worker ticks it repeatedly or concurrently.',
    tests: [
      {
        file: 'apps/api/test/journeys.test.ts',
        name: 'a step runs exactly once even if ticked repeatedly / concurrently',
      },
    ],
  },
  {
    title: 'Quiet hours: 9 am to 9 pm their time',
    claim:
      'A text due at 9:15 pm moves to 9:00 am, and a job that wakes up at night is rescheduled.',
    tests: [
      {
        file: 'apps/api/test/journeys.test.ts',
        name: 'defers SMS1 due at 21:15 Berlin to 09:00 next morning',
      },
      {
        file: 'apps/api/test/journeys.test.ts',
        name: 'a send job that wakes up outside the window is rescheduled to the next morning',
      },
    ],
  },
  {
    title: 'The demo can never reach real Twilio',
    claim:
      'Three layers: the app only creates simulated sends, Postgres refuses Twilio rows for a demo tenant, and the send step rewrites any that slipped through.',
    tests: [
      {
        file: 'apps/api/test/seed.test.ts',
        name: 'creation layer: the app stores only simulated sends/calls for a demo tenant',
      },
      {
        file: 'apps/api/test/seed.test.ts',
        name: 'DB layer: Postgres refuses to store a twilio message or call for a demo tenant',
      },
      {
        file: 'apps/api/test/seed.test.ts',
        name: 'send-time layer: a twilio message queued before the tenant became a demo is rewritten to simulated',
      },
    ],
  },
  {
    title: 'The model never sees contact or card details',
    claim:
      'Phones and emails are masked in every message sent to the model; a card number ends the turn before the model is called.',
    tests: [
      {
        file: 'apps/api/test/unit-voice.test.ts',
        name: 'LLM prompt never contains a phone or email, from the context, the history or this turn',
      },
      {
        file: 'apps/api/test/unit-voice.test.ts',
        name: 'card numbers never reach the model; customer is told to use the texted link',
      },
    ],
  },
  {
    title: 'Tokens and personal data stay out of logs',
    claim:
      'No access token, refresh token, password, email or phone in logs, crash reports or stored error text.',
    tests: [
      {
        file: 'apps/api/test/no-secrets-in-logs.test.ts',
        name: 'a full auth session (register, refresh, authorized call) logs no token, cookie, password or email',
      },
      {
        file: 'apps/api/test/no-secrets-in-logs.test.ts',
        name: 'an unexpected 500 whose message holds an email, phone and Shopify token is logged masked',
      },
      {
        file: 'apps/api/test/no-secrets-in-logs.test.ts',
        name: 'stored error text (inbox last_error, Shopify errors) never keeps an email, phone or token',
      },
    ],
  },
];

export type Status = 'implemented' | 'simulated' | 'planned';
export const STATUS_CHIP: Record<Status, { label: string; tone: 'green' | 'blue' | 'grey' }> = {
  implemented: { label: 'Implemented', tone: 'green' },
  simulated: { label: 'Simulated', tone: 'blue' },
  planned: { label: 'Planned', tone: 'grey' },
};

export const CAPABILITIES: { what: string; status: Status; note: string; source: string }[] = [
  {
    what: 'Shopify + generic webhook ingestion',
    status: 'implemented',
    note: 'Signed, idempotent inbox; out-of-order events handled.',
    source: adr('0016-idempotency-and-ordering.md'),
  },
  {
    what: 'Tenant isolation with Postgres RLS',
    status: 'implemented',
    note: 'Cross-tenant access only through audited platform functions.',
    source: adr('0008-rls-tenant-isolation.md'),
  },
  {
    what: 'Consent ledger, STOP, quiet hours',
    status: 'implemented',
    note: 'Checked when a step is planned and again at send time.',
    source: adr('0020-consent-ledger.md'),
  },
  {
    what: 'AI voice agent',
    status: 'implemented',
    note: 'Turn-based on Twilio speech, about 1.5–3 s per turn; not streaming yet.',
    source: adr('0024-voice-turn-based-and-when-to-stream.md'),
  },
  {
    what: 'Human closers',
    status: 'implemented',
    note: 'Callback task after the AI call; no warm transfer yet.',
    source: adr('0026-human-closers.md'),
  },
  {
    what: 'Double-entry wallet ledger',
    status: 'implemented',
    note: 'Balanced, append-only, enforced by database triggers.',
    source: adr('0027-double-entry-wallet-ledger.md'),
  },
  {
    what: 'Holdout incrementality',
    status: 'implemented',
    note: 'Revenue lift is a point estimate, without a confidence interval.',
    source: adr('0028-incrementality-method.md'),
  },
  {
    what: 'Expiring Shopify offline tokens',
    status: 'implemented',
    note: 'Refreshed under a per-shop lock.',
    source: blob('docs/decisions-log.md'),
  },
  {
    what: 'Texts and calls in the demo stores',
    status: 'simulated',
    note: 'Same flows with a fake provider; real Twilio is blocked in three layers.',
    source: adr('0012-simulated-provider-mode.md'),
  },
  {
    what: 'Wallet top-ups for generic and demo stores',
    status: 'simulated',
    note: 'An audited simulated top-up posts a real balanced entry; live Shopify stores pay through Shopify billing.',
    source: adr('0029-billing-credit-rules-topups-refunds.md'),
  },
  {
    what: 'Streaming voice',
    status: 'planned',
    note: 'Waiting on measured per-turn latency.',
    source: blob('docs/pending.md'),
  },
  {
    what: 'Warm transfer to a live closer',
    status: 'planned',
    note: 'Needs closer presence and availability.',
    source: blob('docs/pending.md'),
  },
  {
    what: 'Shared rate-limit store',
    status: 'planned',
    note: 'In-memory today: fine for one instance, not for scale-out.',
    source: blob('docs/pending.md'),
  },
  {
    what: 'Separate voice consent at checkout',
    status: 'planned',
    note: 'Today: merchant attestation plus text consent.',
    source: blob('docs/pending.md'),
  },
  {
    what: 'Sender number per merchant',
    status: 'planned',
    note: 'Today a shared trial number.',
    source: blob('docs/pending.md'),
  },
  {
    what: 'Languages other than English',
    status: 'planned',
    note: 'English only by decision.',
    source: blob('docs/pending.md'),
  },
];

export const BUGS: { what: string; fix: string; sha: string }[] = [
  {
    what: 'Webhook registration failed with 403 on a new Shopify app.',
    fix: 'Apps created from December 2026 need expiring offline tokens: we now request them and refresh under a per-shop lock.',
    sha: 'e1d618e',
  },
  {
    what: 'Every checkout event failed with “missing required field: id”.',
    fix: 'Shopify removed the checkout id from webhooks in API 2026-04: checkouts are now keyed by token, and replaying the failed events reprocesses them with the fix.',
    sha: 'fc2e799',
  },
  {
    what: 'A 500 after deploy: a migration had run against localhost.',
    fix: 'The migrate command now prints its target database, and the API refuses to start on a stale schema.',
    sha: '47e81bd',
  },
];

export const TOPOLOGY: { name: string; role: string }[] = [
  { name: 'Vercel', role: 'Next.js web app; rewrites /api/* so the browser stays same-origin' },
  { name: 'Render', role: 'Fastify API with the pg-boss worker in the same process' },
  { name: 'Neon', role: 'Postgres 16: pooled connection for the API, direct one for the queue' },
  { name: 'Twilio', role: 'Texts and calls; signed callbacks into the API' },
  { name: 'Shopify', role: 'OAuth, signed webhooks, billing for top-ups' },
  { name: 'UptimeRobot', role: 'Pings /health' },
];

export const DECISIONS: { title: string; why: string; href: string; id: string }[] = [
  {
    id: 'ADR-0003',
    title: 'Same-origin proxy',
    why: 'The refresh cookie can be SameSite=Strict, and there is no CORS for the browser.',
    href: adr('0003-nextjs-same-origin-proxy.md'),
  },
  {
    id: 'ADR-0005',
    title: 'Queue on Postgres, not Redis',
    why: 'One less service on free tiers; the ADR names the load at which to move.',
    href: adr('0005-queue-pg-boss.md'),
  },
  {
    id: 'ADR-0008',
    title: 'Row-level security for tenants',
    why: 'Isolation holds even if a query forgets its tenant filter.',
    href: adr('0008-rls-tenant-isolation.md'),
  },
  {
    id: 'ADR-0017',
    title: 'Inbox, then process',
    why: 'Webhooks are acknowledged fast; business logic runs in the worker with retries.',
    href: adr('0017-inbox-and-async-processing.md'),
  },
  {
    id: 'ADR-0027',
    title: 'Double-entry ledger',
    why: 'Every cent moves as a balanced, append-only entry the database checks.',
    href: adr('0027-double-entry-wallet-ledger.md'),
  },
  {
    id: 'ADR-0028',
    title: 'Holdout for incrementality',
    why: 'Merchants see what recovery adds, not just what it touched.',
    href: adr('0028-incrementality-method.md'),
  },
];
