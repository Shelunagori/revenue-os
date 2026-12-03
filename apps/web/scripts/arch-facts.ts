/**
 * Builds app/architecture/facts.generated.json from the latest local run's report files.
 * Never invents a number: a missing or unreadable source becomes `null`, and the page
 * shows "Not measured yet" for it.
 *
 *   pnpm arch:measure   # API + web unit tests with JSON reports (needs the local DB)
 *   pnpm arch:facts     # collect whatever reports exist, stamp date + commit
 *
 * Inputs (all optional, under reports/ at the repo root, gitignored):
 *   api-vitest.json, web-vitest.json         vitest --reporter=json
 *   api-coverage/coverage-summary.json       coverage json-summary
 *   playwright.json                          playwright --reporter=json
 *   k6-<scenario>-run<i>.json                k6 --summary-export, one per run (k6/bench.sh)
 *   k6-wallet-verify-run<i>.json             k6-verify after each wallet race; the page
 *                                            shows the median of the runs
 */
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface TestRun {
  total: number;
  passed: number;
  failed: number;
}
export interface Coverage {
  lines: number;
  branches: number;
  functions: number;
  statements: number;
}
export interface K6Result {
  scenario: string;
  /** number of runs; every metric below is the median across them */
  runs: number;
  requests: number;
  ratePerSec: number;
  p95Ms: number;
  failedRate: number;
}
export interface E2eRun extends TestRun {
  axeChecks: number;
}
export interface Facts {
  generatedAt: string;
  commit: string | null;
  apiTests: TestRun | null;
  webTests: TestRun | null;
  coverage: Coverage | null;
  e2e: E2eRun | null;
  k6: K6Result[];
  walletVerified: boolean | null;
}

export interface Sources {
  apiVitest?: unknown;
  webVitest?: unknown;
  coverageSummary?: unknown;
  playwright?: unknown;
  /** k6 --summary-export files per scenario, one per run */
  k6Runs?: Record<string, unknown[]>;
  /** k6-verify output, one per wallet-race run */
  walletVerifyRuns?: unknown[];
  /** number of expectAccessible() calls in the e2e specs */
  axeChecks?: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export function vitestRun(raw: unknown): TestRun | null {
  const r = obj(raw);
  const total = num(r?.numTotalTests);
  const passed = num(r?.numPassedTests);
  const failed = num(r?.numFailedTests);
  return total !== null && passed !== null && failed !== null ? { total, passed, failed } : null;
}

export function coverageOf(raw: unknown): Coverage | null {
  const t = obj(obj(raw)?.total);
  const pct = (k: string) => num(obj(t?.[k])?.pct);
  const lines = pct('lines');
  const branches = pct('branches');
  const functions = pct('functions');
  const statements = pct('statements');
  return lines !== null && branches !== null && functions !== null && statements !== null
    ? { lines, branches, functions, statements }
    : null;
}

export function playwrightRun(raw: unknown, axeChecks: number): E2eRun | null {
  const s = obj(obj(raw)?.stats);
  const expected = num(s?.expected);
  const unexpected = num(s?.unexpected);
  const flaky = num(s?.flaky) ?? 0;
  if (expected === null || unexpected === null) return null;
  return {
    total: expected + unexpected + flaky,
    passed: expected + flaky,
    failed: unexpected,
    axeChecks,
  };
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Median of each metric across runs; null if any run is unreadable. */
export function k6Median(scenario: string, runs: unknown[]): K6Result | null {
  const parsed = runs.map((r) => k6Of(scenario, r));
  if (!parsed.length || parsed.some((r) => r === null)) return null;
  const ok = parsed as Omit<K6Result, 'runs'>[];
  return {
    scenario,
    runs: ok.length,
    requests: median(ok.map((r) => r.requests)),
    ratePerSec: median(ok.map((r) => r.ratePerSec)),
    p95Ms: median(ok.map((r) => r.p95Ms)),
    failedRate: median(ok.map((r) => r.failedRate)),
  };
}

export function k6Of(scenario: string, raw: unknown): Omit<K6Result, 'runs'> | null {
  const m = obj(obj(raw)?.metrics);
  const reqs = obj(m?.http_reqs);
  const dur = obj(m?.http_req_duration);
  const failed = obj(m?.http_req_failed);
  const requests = num(reqs?.count);
  const ratePerSec = num(reqs?.rate);
  const p95Ms = num(dur?.['p(95)']);
  const failedRate = num(failed?.value) ?? num(failed?.rate);
  return requests !== null && ratePerSec !== null && p95Ms !== null && failedRate !== null
    ? { scenario, requests, ratePerSec, p95Ms, failedRate }
    : null;
}

export function walletVerified(raw: unknown): boolean | null {
  const r = obj(raw);
  if (!r) return null;
  const n = (k: string) => num(obj(r[k])?.n);
  const keys = ['unbalanced', 'drift', 'duplicateRefunds', 'overReversed', 'reversalMismatch'];
  const counts = keys.map(n);
  if (counts.some((c) => c === null)) return null;
  const w = obj(r.wallet);
  if (!w || w.cached === undefined) return null;
  return counts.every((c) => c === 0) && String(w.cached) === String(w.expected);
}

export const K6_SCENARIOS = ['wallet-race', 'webhooks', 'dashboard'] as const;
export const K6_LABEL: Record<string, string> = {
  'wallet-race': 'Wallet race (top-ups + refunds on one wallet)',
  webhooks: 'Signed webhook ingestion',
  dashboard: 'Dashboard read mix',
};
const fmt = (n: number, digits = 0) =>
  n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
export const stampDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

/** Replaces the text between <!-- name:start --> and <!-- name:end -->. Throws without both. */
function replaceBlock(readme: string, name: string, body: string): string {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const a = readme.indexOf(start);
  const b = readme.indexOf(end);
  if (a < 0 || b < a) throw new Error(`README needs ${start} and ${end} markers`);
  return `${readme.slice(0, a + start.length)}\n${body}\n${readme.slice(b)}`;
}

const stamp = (f: Facts) =>
  `Measured on ${stampDate(f.generatedAt)} at \`${f.commit ?? 'unknown commit'}\``;

/** README k6 table, generated from the same facts as the page. Throws without both markers. */
export function withK6Block(readme: string, f: Facts): string {
  const rows = K6_SCENARIOS.map((s) => {
    const r = f.k6.find((k) => k.scenario === s);
    return r
      ? `| ${K6_LABEL[s]} | ${fmt(r.ratePerSec)} req/s | ${fmt(r.p95Ms)} ms | ${fmt(r.failedRate * 100, 2)}% | ${r.runs} |`
      : `| ${K6_LABEL[s]} | Not measured yet | | | |`;
  });
  const wallet =
    f.walletVerified === null
      ? '| Wallet invariants after the race | Not measured yet | | | |'
      : `| Wallet invariants after the race | ${f.walletVerified ? 'Hold in every run' : 'BROKEN'} | | | |`;
  const table = [
    `${stamp(f)}.`,
    '',
    '| scenario | throughput (median) | p95 (median) | errors | runs |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    wallet,
  ].join('\n');
  return replaceBlock(readme, 'k6', table);
}

/** README "How we know it's correct" numbers, from the same facts as the page. */
export function withProofBlock(readme: string, f: Facts): string {
  const t = (label: string, r: TestRun | null, what: string) =>
    r ? `**${fmt(r.passed)}/${fmt(r.total)}** ${what}` : `${label}: not measured yet`;
  const c = f.coverage;
  const parts = [
    t('API tests', f.apiTests, 'API unit + integration tests against real Postgres') +
      (c
        ? ` (coverage ${fmt(c.lines, 1)}% lines / ${fmt(c.branches, 1)}% branches; CI gate 80%)`
        : ''),
    t('Web tests', f.webTests, 'web unit tests'),
    f.e2e
      ? `**${fmt(f.e2e.passed)}/${fmt(f.e2e.total)}** Playwright tests (desktop + mobile, ${f.e2e.axeChecks} axe WCAG 2.1 AA checks in the specs)`
      : 'Playwright: not measured yet',
    f.walletVerified === null
      ? 'wallet race invariants: not measured yet'
      : `wallet invariants ${f.walletVerified ? 'hold after every k6 race' : 'BROKEN after a k6 race'}`,
  ];
  return replaceBlock(readme, 'proof', `${stamp(f)}: ${parts.join(' · ')}.`);
}

export function withReadmeBlocks(readme: string, f: Facts): string {
  return withK6Block(withProofBlock(readme, f), f);
}

/** The README's generated blocks say exactly what facts.generated.json (the page's source) says. */
export function readmeMatches(readme: string, f: Facts): boolean {
  return withReadmeBlocks(readme, f) === readme;
}

/** true only if every run verified; null if there are none or one is unreadable. */
export function allVerified(runs: unknown[]): boolean | null {
  const v = runs.map(walletVerified);
  if (!v.length || v.some((x) => x === null)) return null;
  return v.every(Boolean);
}

export function buildFacts(src: Sources, generatedAt: string, commit: string | null): Facts {
  return {
    generatedAt,
    commit,
    apiTests: vitestRun(src.apiVitest),
    webTests: vitestRun(src.webVitest),
    coverage: coverageOf(src.coverageSummary),
    e2e: playwrightRun(src.playwright, src.axeChecks ?? 0),
    k6: Object.entries(src.k6Runs ?? {})
      .map(([name, runs]) => k6Median(name, runs))
      .filter((r): r is K6Result => r !== null)
      .sort((a, b) => a.scenario.localeCompare(b.scenario)),
    walletVerified: allVerified(src.walletVerifyRuns ?? []),
  };
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** README as committed is prettier-formatted (lint-staged), so compare in that form. */
async function check(root: string) {
  const facts = JSON.parse(
    readFileSync(join(root, 'apps/web/app/architecture/facts.generated.json'), 'utf8'),
  ) as Facts;
  const readmePath = join(root, 'README.md');
  const readme = readFileSync(readmePath, 'utf8');
  const prettier = await import('prettier');
  const options = { ...((await prettier.resolveConfig(readmePath)) ?? {}), filepath: readmePath };
  const expected = await prettier.format(withReadmeBlocks(readme, facts), options);
  const ok = expected === readme;
  if (!ok) {
    console.error('README numbers differ from facts.generated.json: run pnpm arch:facts');
    process.exit(1);
  }
  // eslint-disable-next-line no-console -- CLI output
  console.log(`README matches facts.generated.json (${facts.commit})`);
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  if (process.argv.includes('--check')) return check(root);
  const rep = join(root, 'reports');
  const runsOf = (prefix: string) =>
    readdirSync(rep)
      .filter((f) => f.startsWith(`${prefix}-run`) && f.endsWith('.json'))
      .sort()
      .map((f) => readJson(join(rep, f)));
  const k6Runs: Record<string, unknown[]> = {};
  for (const s of K6_SCENARIOS) {
    const runs = existsSync(rep) ? runsOf(`k6-${s}`) : [];
    if (runs.length) k6Runs[s] = runs;
  }
  const walletVerifyRuns = existsSync(rep) ? runsOf('k6-wallet-verify') : [];
  const specs = ['merchant', 'mobile', 'operator', 'architecture'].map((f) =>
    join(root, 'apps/web/e2e', `${f}.spec.ts`),
  );
  const axeChecks = specs
    .filter(existsSync)
    .reduce((n, f) => n + (readFileSync(f, 'utf8').match(/expectAccessible\(/g)?.length ?? 0), 0);
  let commit: string | null = null;
  try {
    commit = execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim();
    if (execSync('git status --porcelain', { cwd: root }).toString().trim()) commit += '+dirty';
  } catch {
    commit = null;
  }
  const facts = buildFacts(
    {
      apiVitest: readJson(join(rep, 'api-vitest.json')),
      webVitest: readJson(join(rep, 'web-vitest.json')),
      coverageSummary: readJson(join(rep, 'api-coverage/coverage-summary.json')),
      playwright: readJson(join(rep, 'playwright.json')),
      k6Runs,
      walletVerifyRuns,
      axeChecks,
    },
    new Date().toISOString(),
    commit,
  );
  const out = join(root, 'apps/web/app/architecture/facts.generated.json');
  writeFileSync(out, `${JSON.stringify(facts, null, 2)}\n`);
  const readmePath = join(root, 'README.md');
  writeFileSync(readmePath, withReadmeBlocks(readFileSync(readmePath, 'utf8'), facts));
  const missing = Object.entries(facts)
    .filter(([, v]) => v === null || (Array.isArray(v) && v.length === 0))
    .map(([k]) => k);
  // eslint-disable-next-line no-console -- CLI output
  console.log(`wrote ${out}${missing.length ? `\nnot measured: ${missing.join(', ')}` : ''}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
