/** Message copy. Every marketing SMS identifies the sender and carries opt-out instructions. */
const OPT_OUT = 'Reply STOP to opt out.';

export function sms1(store: string, recoveryUrl: string | null): string {
  const link = recoveryUrl ? ` Complete your order here: ${recoveryUrl}` : '';
  return `${store}: You left something in your cart.${link} ${OPT_OUT}`;
}

export function sms2(
  store: string,
  percent: number,
  code: string,
  expiresAt: Date,
  recoveryUrl: string | null,
): string {
  const until = expiresAt.toISOString().slice(0, 10);
  const link = recoveryUrl ? ` ${recoveryUrl}` : '';
  return `${store}: Still thinking it over? Here is ${percent}% off, one use, valid until ${until}: ${code}${link} ${OPT_OUT}`;
}

export const replies = {
  optOut: (store: string) =>
    `${store}: You're unsubscribed and won't receive more messages. Reply START to resubscribe.`,
  optIn: (store: string) => `${store}: You're resubscribed to cart reminders. ${OPT_OUT}`,
  help: (store: string) => `${store}: Cart reminders. Msg & data rates may apply. ${OPT_OUT}`,
};
