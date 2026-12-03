import { describe, expect, it } from 'vitest';
import { buildFacts, readmeMatches, withK6Block, withReadmeBlocks } from '../scripts/arch-facts';

const AT = '2026-12-03T10:00:00.000Z';

describe('arch-facts', () => {
  it('a missing or malformed source is null, never a made-up number', () => {
    const f = buildFacts(
      {
        apiVitest: undefined,
        coverageSummary: { total: { lines: { pct: 'x' } } },
        k6Runs: { webhooks: [{}] },
      },
      AT,
      'abc1234',
    );
    expect(f).toEqual({
      generatedAt: AT,
      commit: 'abc1234',
      apiTests: null,
      webTests: null,
      coverage: null,
      e2e: null,
      k6: [],
      walletVerified: null,
    });
  });

  it('reads vitest, coverage, playwright, k6 and the wallet verifier as they are written', () => {
    const f = buildFacts(
      {
        apiVitest: { numTotalTests: 10, numPassedTests: 9, numFailedTests: 1 },
        coverageSummary: {
          total: {
            lines: { pct: 97.1 },
            branches: { pct: 85.2 },
            functions: { pct: 95 },
            statements: { pct: 96.9 },
          },
        },
        playwright: { stats: { expected: 12, unexpected: 0, flaky: 1 } },
        axeChecks: 14,
        k6Runs: {
          webhooks: [
            {
              metrics: {
                http_reqs: { count: 24000, rate: 800 },
                http_req_duration: { 'p(95)': 39.2 },
                http_req_failed: { value: 0 },
              },
            },
          ],
        },
        walletVerifyRuns: [
          {
            unbalanced: { n: 0 },
            drift: { n: 0 },
            duplicateRefunds: { n: 0 },
            overReversed: { n: 0 },
            reversalMismatch: { n: 0 },
            wallet: { cached: '100', expected: '100' },
          },
        ],
      },
      AT,
      null,
    );
    expect(f.apiTests).toEqual({ total: 10, passed: 9, failed: 1 });
    expect(f.coverage?.lines).toBe(97.1);
    expect(f.e2e).toEqual({ total: 13, passed: 13, failed: 0, axeChecks: 14 });
    expect(f.k6).toEqual([
      {
        scenario: 'webhooks',
        runs: 1,
        requests: 24000,
        ratePerSec: 800,
        p95Ms: 39.2,
        failedRate: 0,
      },
    ]);
    expect(f.walletVerified).toBe(true);
  });

  it('wallet drift makes walletVerified false', () => {
    const f = buildFacts(
      {
        walletVerifyRuns: [
          {
            unbalanced: { n: 0 },
            drift: { n: 1 },
            duplicateRefunds: { n: 0 },
            overReversed: { n: 0 },
            reversalMismatch: { n: 0 },
            wallet: { cached: '1', expected: '1' },
          },
        ],
      },
      AT,
      null,
    );
    expect(f.walletVerified).toBe(false);
  });
});

describe('arch-facts: repeated k6 runs', () => {
  const run = (rate: number, p95: number, failed = 0) => ({
    metrics: {
      http_reqs: { count: rate * 30, rate },
      http_req_duration: { 'p(95)': p95 },
      http_req_failed: { value: failed },
    },
  });
  const ok = {
    unbalanced: { n: 0 },
    drift: { n: 0 },
    duplicateRefunds: { n: 0 },
    overReversed: { n: 0 },
    reversalMismatch: { n: 0 },
    wallet: { cached: '5', expected: '5' },
  };

  it('publishes the median of each metric across runs, with the run count', () => {
    const f = buildFacts(
      { k6Runs: { webhooks: [run(800, 99), run(790, 85), run(805, 88)] } },
      AT,
      null,
    );
    expect(f.k6).toEqual([
      { scenario: 'webhooks', runs: 3, requests: 24000, ratePerSec: 800, p95Ms: 88, failedRate: 0 },
    ]);
  });

  it('wallet invariants hold only if every run verified', () => {
    const bad = { ...ok, drift: { n: 1 } };
    expect(buildFacts({ walletVerifyRuns: [ok, ok, ok] }, AT, null).walletVerified).toBe(true);
    expect(buildFacts({ walletVerifyRuns: [ok, bad, ok] }, AT, null).walletVerified).toBe(false);
    expect(buildFacts({ walletVerifyRuns: [ok, {}] }, AT, null).walletVerified).toBe(null);
  });
});

describe('arch-facts: README k6 block', () => {
  it('renders the same medians as the page, stamped, between the markers', () => {
    const f = buildFacts(
      {
        k6Runs: {
          webhooks: [
            {
              metrics: {
                http_reqs: { count: 24000, rate: 799.7 },
                http_req_duration: { 'p(95)': 88.4 },
                http_req_failed: { value: 0 },
              },
            },
          ],
        },
      },
      AT,
      'abc1234',
    );
    const readme = 'intro\n<!-- k6:start -->\nold table\n<!-- k6:end -->\noutro\n';
    const out = withK6Block(readme, f);
    expect(out.startsWith('intro\n<!-- k6:start -->\n')).toBe(true);
    expect(out.endsWith('<!-- k6:end -->\noutro\n')).toBe(true);
    expect(out).not.toContain('old table');
    expect(out).toContain('3 Dec 2026');
    expect(out).toContain('abc1234');
    expect(out).toMatch(/Signed webhook ingestion \| 800 req\/s \| 88 ms \| 0\.00% \| 1/);
    expect(out).toMatch(/Dashboard read mix \| Not measured yet/);
    expect(out).toMatch(/Wallet invariants after the race \| Not measured yet/);
  });

  it('refuses a README without the markers instead of appending a table', () => {
    expect(() => withK6Block('no markers here', buildFacts({}, AT, null))).toThrow(/k6:start/);
  });
});

describe('arch-facts: README proof block and consistency check', () => {
  const facts = buildFacts(
    {
      apiVitest: { numTotalTests: 534, numPassedTests: 534, numFailedTests: 0 },
      webVitest: { numTotalTests: 76, numPassedTests: 76, numFailedTests: 0 },
      coverageSummary: {
        total: {
          lines: { pct: 97.52 },
          branches: { pct: 85.69 },
          functions: { pct: 95.5 },
          statements: { pct: 97.5 },
        },
      },
      playwright: { stats: { expected: 25, unexpected: 0, flaky: 0 } },
      axeChecks: 11,
    },
    AT,
    'abc1234',
  );
  const readme =
    'a\n<!-- proof:start -->\nold\n<!-- proof:end -->\nb\n<!-- k6:start -->\nold\n<!-- k6:end -->\nc\n';

  it('writes test counts, coverage and e2e from the facts', () => {
    const out = withReadmeBlocks(readme, facts);
    expect(out).toContain('**534/534** API unit + integration tests');
    expect(out).toContain('97.5% lines / 85.7% branches');
    expect(out).toContain('**76/76** web unit tests');
    expect(out).toContain('**25/25** Playwright tests');
    expect(out).toContain('abc1234');
    expect(out).not.toContain('old');
  });

  it('says "not measured yet" instead of a number when a source is missing', () => {
    const out = withReadmeBlocks(readme, buildFacts({}, AT, null));
    expect(out).toMatch(/API tests: not measured yet/);
  });

  it('check passes only when the README matches the facts the page renders', () => {
    const current = withReadmeBlocks(readme, facts);
    expect(readmeMatches(current, facts)).toBe(true);
    expect(readmeMatches(current.replace('534/534', '497/497'), facts)).toBe(false);
  });
});
