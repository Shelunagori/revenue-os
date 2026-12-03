import { z } from 'zod';
import type { LlmProvider } from '../llm/providers.js';
import {
  CARD_MASK,
  detectSpokenIntent,
  maskCardNumbers,
  maskContactDetails,
  sanitizeReply,
} from './guardrails.js';

export const AgentAction = z.enum([
  'continue',
  'send_link',
  'send_discount',
  'handoff_human',
  'opt_out',
  'end',
]);
export type AgentAction = z.infer<typeof AgentAction>;
export const AgentOutcome = z.enum(['will_complete', 'not_interested', 'no_decision']);

const AgentOutput = z.object({
  reply: z.string().min(1).max(2000),
  action: AgentAction,
  outcome: AgentOutcome.optional(),
});

export interface AgentContext {
  storeName: string;
  items: { title: string; quantity: number }[];
  totalFormatted: string;
  discountPercent: number;
  /** SMS consent: link/discount can only be delivered by text. */
  canText: boolean;
  turn: number;
  maxTurns: number;
}

export interface Turn {
  speaker: 'agent' | 'customer' | 'system';
  text: string;
}

export interface Decision {
  reply: string;
  action: AgentAction;
  outcome?: z.infer<typeof AgentOutcome>;
  source: 'llm' | 'rule' | 'fallback';
}

/** Fixed, never model-generated: the legally required disclosure is always said first. */
export function openingLine(storeName: string): string {
  return (
    `Hi, this is an automated assistant calling on behalf of ${storeName}. This call may be transcribed. ` +
    `I'm calling about the items you left in your cart. Do you have a moment?`
  );
}

const GOODBYE_NO_TEXT =
  'Thanks for your time. You can complete your order on our website any time. Goodbye!';

function systemPrompt(c: AgentContext): string {
  return [
    `You are a polite, brief phone assistant for the online store "${c.storeName}", calling a customer about their abandoned cart.`,
    `You have already disclosed that you are an automated assistant.`,
    `Cart: ${c.items.map((i) => `${i.quantity} x ${i.title}`).join(', ') || 'unknown items'}; total ${c.totalFormatted}.`,
    c.canText
      ? `You may offer to TEXT a secure checkout link (action "send_link") or a single-use ${c.discountPercent}% discount code (action "send_discount"). Never read out links or codes. Never offer any other discount.`
      : `You cannot send texts to this customer. Do not offer links or codes.`,
    `Never ask for or accept payment details on the call. Never invent prices, stock, or shipping facts; say the website has the details.`,
    `If the customer asks for a person use "handoff_human"; if they ask not to be called use "opt_out".`,
    `Keep each reply under 2 short sentences. Reply ONLY with JSON: {"reply": string, "action": "continue"|"send_link"|"send_discount"|"handoff_human"|"opt_out"|"end", "outcome"?: "will_complete"|"not_interested"|"no_decision"}.`,
  ].join('\n');
}

function fallback(c: AgentContext): Decision {
  return c.canText
    ? {
        reply: "Sorry about that. I'll text you a secure link to complete your order. Goodbye!",
        action: 'send_link',
        outcome: 'no_decision',
        source: 'fallback',
      }
    : { reply: GOODBYE_NO_TEXT, action: 'end', outcome: 'no_decision', source: 'fallback' };
}

/**
 * One conversational turn. Order: deterministic rules first (card numbers, opt-out,
 * human request, turn limit), then the model (validated + sanitized, one retry),
 * then a safe fallback.
 */
export async function decideTurn(
  llm: LlmProvider,
  c: AgentContext,
  history: Turn[],
  customerText: string,
): Promise<Decision> {
  const masked = maskCardNumbers(customerText);
  if (masked.includes(CARD_MASK)) {
    return c.canText
      ? {
          reply:
            "For your security, please don't share card details on the phone. I'll text you a secure link to complete your order. Goodbye!",
          action: 'send_link',
          outcome: 'will_complete',
          source: 'rule',
        }
      : {
          reply:
            "For your security, please don't share card details on the phone. " + GOODBYE_NO_TEXT,
          action: 'end',
          source: 'rule',
        };
  }
  const intent = detectSpokenIntent(masked);
  if (intent === 'opt_out')
    return {
      reply: "Understood, we won't call you again. Goodbye.",
      action: 'opt_out',
      source: 'rule',
    };
  if (intent === 'human') {
    return {
      reply: "Of course. I'll have a member of our team call you back shortly. Goodbye!",
      action: 'handoff_human',
      source: 'rule',
    };
  }
  if (c.turn >= c.maxTurns) {
    return c.canText
      ? {
          reply: "I'll text you the link so you can finish whenever it suits you. Thanks, goodbye!",
          action: 'send_link',
          outcome: 'no_decision',
          source: 'rule',
        }
      : { reply: GOODBYE_NO_TEXT, action: 'end', outcome: 'no_decision', source: 'rule' };
  }

  const messages = [
    ...history
      .filter((t) => t.speaker !== 'system')
      .map((t) => ({
        role: t.speaker === 'agent' ? ('assistant' as const) : ('user' as const),
        // history is stored transcript text: mask cards and contact details again
        content: maskContactDetails(maskCardNumbers(t.text)),
      })),
    { role: 'user' as const, content: maskContactDetails(masked) },
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string;
    try {
      raw = await llm.complete({ system: systemPrompt(c), messages });
    } catch {
      return fallback(c);
    }
    let parsed: z.infer<typeof AgentOutput>;
    try {
      const r = AgentOutput.safeParse(JSON.parse(raw));
      if (!r.success) continue;
      parsed = r.data;
    } catch {
      continue;
    }
    const reply = sanitizeReply(parsed.reply, c.discountPercent);
    if (!reply) continue;
    if (!c.canText && (parsed.action === 'send_link' || parsed.action === 'send_discount')) {
      return { reply: GOODBYE_NO_TEXT, action: 'end', outcome: parsed.outcome, source: 'llm' };
    }
    return {
      reply,
      action: parsed.action,
      ...(parsed.outcome ? { outcome: parsed.outcome } : {}),
      source: 'llm',
    };
  }
  return fallback(c);
}
