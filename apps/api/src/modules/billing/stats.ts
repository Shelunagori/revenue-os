/** Pure statistics for the incrementality report (ADR-0028). 95% level. */
const Z = 1.959963984540054;

export function wilson(x: number, n: number, z = Z) {
  if (n === 0) return { p: null, low: 0, high: 1 };
  const p = x / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / den;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return { p, low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

/** Newcombe (1998) hybrid score interval (method 10) for p1 - p2. */
export function newcombeDiff(x1: number, n1: number, x2: number, n2: number) {
  if (n1 === 0 || n2 === 0) return { diff: null, low: null, high: null };
  const a = wilson(x1, n1);
  const b = wilson(x2, n2);
  const p1 = x1 / n1;
  const p2 = x2 / n2;
  const d = p1 - p2;
  return {
    diff: d,
    low: d - Math.sqrt((p1 - a.low) ** 2 + (b.high - p2) ** 2),
    high: d + Math.sqrt((a.high - p1) ** 2 + (p2 - b.low) ** 2),
  };
}

function normCdf(x: number): number {
  // Abramowitz-Stegun 7.1.26 erf approximation (|err| < 1.5e-7)
  const t = 1 / (1 + 0.3275911 * (Math.abs(x) / Math.SQRT2));
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Two-sided pooled two-proportion z-test. */
export function twoProportionPValue(x1: number, n1: number, x2: number, n2: number): number | null {
  if (!n1 || !n2) return null;
  const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  if (se === 0) return 1;
  const z = (x1 / n1 - x2 / n2) / se;
  return 2 * (1 - normCdf(Math.abs(z)));
}
