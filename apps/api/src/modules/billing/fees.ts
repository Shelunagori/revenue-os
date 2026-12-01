/** fee = amount * bps / 10000, rounded half-up, in BigInt (no float on money). */
export function feeFor(amountMinor: number, bps: number): number {
  const v = (BigInt(amountMinor) * BigInt(bps) + 5000n) / 10000n;
  return Number(v);
}

/**
 * Fee to reverse for a (partial) refund: proportional to refund/order, floored
 * (we never give back more than charged), capped by what is still un-reversed.
 */
export function proportionalReversal(p: {
  feeMinor: number;
  orderMinor: number;
  refundMinor: number;
  alreadyReversed: number;
}): number {
  const left = p.feeMinor - p.alreadyReversed;
  if (left <= 0 || p.orderMinor <= 0) return 0;
  const refund = Math.min(p.refundMinor, p.orderMinor);
  const share = Number((BigInt(p.feeMinor) * BigInt(refund)) / BigInt(p.orderMinor));
  return Math.max(0, Math.min(share, left));
}
