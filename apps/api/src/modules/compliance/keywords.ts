export type InboundIntent = 'opt_out' | 'opt_in' | 'help' | 'human' | 'other';

// CTIA / carrier standard keywords (user decision). Opt-out matches on the FIRST word:
// a false positive (we stop texting) is always the safe side.
const OPT_OUT = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const OPT_IN = new Set(['START', 'UNSTOP']);
const HELP = new Set(['HELP', 'INFO']);
const HUMAN =
  /\b(human|person|agent|representative|someone|somebody|real person|call me|talk to|speak to|speak with)\b/i;

export function classifyInbound(body: string): InboundIntent {
  const normalized = body
    .trim()
    .toUpperCase()
    .replace(/[^A-Z\s]/g, '');
  const first = normalized.split(/\s+/)[0] ?? '';
  if (OPT_OUT.has(first)) return 'opt_out';
  if (OPT_IN.has(normalized)) return 'opt_in';
  if (HELP.has(normalized)) return 'help';
  if (HUMAN.test(body)) return 'human';
  return 'other';
}
