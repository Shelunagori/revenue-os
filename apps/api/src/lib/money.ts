/** Fraction digits per ISO 4217 currency, from the platform's Intl data. */
export function currencyExponent(currency: string): number {
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/** "19.99" + EUR -> 1999. String math only: no floats ever touch money. */
export function toMinorUnits(amount: string | number, currency: string): number {
  const s = String(amount).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`invalid amount: ${s}`);
  const exp = currencyExponent(currency);
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > exp) throw new Error(`amount ${s} has more precision than ${currency} allows`);
  const minor = BigInt(m[1]!) * 10n ** BigInt(exp) + BigInt(frac.padEnd(exp, '0') || '0');
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('amount too large');
  return Number(minor);
}
