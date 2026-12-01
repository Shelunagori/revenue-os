/** Money for people: whole units for headline numbers, cents in tables. */
export function money(
  minor: number | null | undefined,
  currency: string | null | undefined,
  opts: { whole?: boolean } = {},
) {
  if (minor === null || minor === undefined || !currency) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: opts.whole ? 0 : 2,
    minimumFractionDigits: opts.whole ? 0 : 2,
  }).format(minor / 100);
}

export const percent = (x: number | null | undefined, digits = 0) =>
  x === null || x === undefined ? '—' : `${(x * 100).toFixed(digits)}%`;
export const points = (x: number) => `${Math.round(Math.abs(x) * 100)} points`;
