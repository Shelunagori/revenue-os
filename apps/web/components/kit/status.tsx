import {
  Ban,
  BellRing,
  CalendarClock,
  CheckCircle2,
  Clock,
  CreditCard,
  Hand,
  Link2,
  MessageSquare,
  MessageSquareReply,
  MousePointerClick,
  Moon,
  PauseCircle,
  Phone,
  PhoneCall,
  PhoneMissed,
  PhoneOff,
  ShoppingCart,
  SkipForward,
  Tag,
  UserRound,
  Voicemail,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import type { JourneySummary } from '@revenue-os/shared';
import type { Tone } from './primitives';

/* Words for codes: every label the merchant reads comes from here. */

export const SKIP_REASON: Record<string, string> = {
  no_sms_consent: 'no SMS consent',
  no_voice_consent: 'no consent to calls',
  no_phone: 'no phone number',
  unknown_timezone: "we can't tell their time zone",
  quiet_hours: 'outside 9 am to 9 pm their time',
  wallet_empty: 'wallet empty',
  purchased_before_start: 'they bought before we started',
};

export const STEP_LABEL: Record<string, string> = {
  start: 'First text',
  sms1: 'First text',
  voice: 'Call',
  sms2: 'Code text',
  expire: 'Ends',
};

export const EVENT_LABEL: Record<string, string> = {
  created: 'Cart abandoned',
  started: 'Journey started',
  holdout: 'Holdout: we stay quiet',
  sms_queued: 'Text queued',
  sms_sent: 'Text sent',
  sms_failed: 'Text failed',
  sms_cancelled: 'Text cancelled',
  sms_deferred_quiet_hours: 'Text waits for 9 am',
  deferred_quiet_hours: 'Waiting for 9 am their time',
  step_skipped: 'Step skipped',
  call_routed: 'Call planned',
  call_dialing: 'Calling',
  call_answered: 'Call answered',
  call_outcome: 'Call ended',
  call_ended: 'Call ended',
  call_voicemail_hangup: 'Voicemail, hung up',
  call_deferred_gap: 'Call waits 30 min after a text',
  call_deferred_quiet_hours: 'Call waits for 9 am',
  call_cancelled: 'Call cancelled',
  discount_issued: 'Code issued',
  link_clicked: 'Opened the cart link',
  reply_received: 'Shopper replied',
  opted_out: 'Shopper opted out',
  human_requested: 'Asked for a person',
  human_claimed: 'Closer took it',
  human_outcome: 'Closer logged the call',
  recovered: 'Bought',
  expired: 'Ended',
  cancelled: 'Bought before we started',
  credit_evaluated: 'Billing checked',
  paused_wallet_empty: 'Paused: wallet empty',
  fast_forwarded: 'Skipped ahead (demo)',
  fast_forward_blocked: 'Fast-forward blocked: outside 9 AM–9 PM their time',
  previewed_at_window: 'Preview at 9:00 AM their time (demo)',
  checkout_merged: 'Another cart merged in',
};

/** Timeline label; a skipped step always says which step and why. */
export function eventLabel(e: { type: string; detail: Record<string, unknown> }) {
  if (e.type === 'step_skipped') {
    const step = STEP_LABEL[String(e.detail.step)] ?? 'Step';
    const why = SKIP_REASON[String(e.detail.reason)] ?? String(e.detail.reason ?? 'not allowed');
    return `Skipped ${step.toLowerCase()}: ${why}`;
  }
  return EVENT_LABEL[e.type] ?? e.type;
}

export const OUTCOME: Record<string, string> = {
  link_sent: 'Talked, sent the cart link',
  discount_sent: 'Talked, sent a discount code',
  handoff: 'Asked for a person',
  not_interested: 'Not interested',
  opted_out: 'Asked us to stop calling',
  voicemail_hangup: 'Voicemail, we hung up',
  will_complete: 'Will complete the order',
  no_decision: 'Talked, no decision',
  error: 'Call failed',
};

export const STATUS: Record<string, string> = {
  dialing: 'Dialing',
  ringing: 'Ringing',
  in_progress: 'On the call',
  completed: 'Talked',
  no_answer: 'No answer',
  busy: 'Busy',
  failed: 'Call failed',
  voicemail: 'Voicemail, we hung up',
  cancelled: 'Cancelled',
};

/** A call where the shopper actually talked with us. */
export const talked = (c: { status: string; outcome: string | null; turns: number }) =>
  ['completed', 'in_progress'].includes(c.status) &&
  !['voicemail_hangup', 'error'].includes(c.outcome ?? '') &&
  c.turns > 0;

/** One line for calls without a conversation, instead of an empty transcript. */
export const NO_TALK: Record<string, string> = {
  no_answer: 'No one picked up. We never leave voicemails, so the journey moves on.',
  voicemail: 'Voicemail answered, so we hung up without leaving a message.',
  voicemail_hangup: 'Voicemail answered, so we hung up without leaving a message.',
  busy: 'The line was busy. The journey moves on to the next step.',
  failed: 'The call could not be placed.',
  error: 'The call could not be placed.',
  cancelled: 'Cancelled before dialing (the shopper bought or opted out first).',
  dialing: 'Dialing…',
  ringing: 'Ringing…',
};

export const callLabel = (c: { status: string; outcome: string | null }) =>
  (c.outcome && OUTCOME[c.outcome]) || STATUS[c.status] || c.status;

export type Stage = NonNullable<JourneySummary['stage']>;
export const STAGE: Record<Stage | 'ended', [string, Tone]> = {
  in_progress: ['In progress', 'blue'],
  waiting_closer: ['Waiting on closer', 'amber'],
  recovered: ['Recovered', 'green'],
  holdout: ['Holdout', 'grey'],
  stopped: ['Stopped', 'red'],
  ended: ['Ended', 'grey'],
};
export function stageOf(
  j: Pick<JourneySummary, 'stage' | 'status' | 'isHoldout'>,
): Stage | 'ended' {
  if (j.stage) return j.stage;
  if (j.isHoldout) return 'holdout';
  return 'ended';
}
/** Journey progress: text sent, call placed, code text sent (0-3 dots). */
export function journeyProgress(
  j: Pick<JourneySummary, 'contacts' | 'nextStep' | 'status' | 'isHoldout'>,
) {
  if (j.isHoldout) return 0;
  let n = 0;
  if (j.contacts.texts > 0) n = 1;
  if (j.contacts.calls > 0) n = 2;
  if (j.contacts.texts > 1 || j.status === 'recovered')
    n = Math.max(n, j.status === 'recovered' ? 3 : 2);
  return n;
}

export const CREDIT_REASON: Record<string, string> = {
  link_click: 'Clicked link',
  discount_code: 'Used code',
  answered_call: 'Answered call',
};
export const CREDIT_STATUS: Record<string, [string, Tone]> = {
  credited: ['Ours', 'green'],
  not_credited: ['Not ours', 'grey'],
  pending: ['Checking', 'amber'],
};
export const CLOSER_REASON: Record<string, [string, Tone]> = {
  cart_above_threshold: ['Big cart', 'green'],
  ai_handoff: ['Asked the AI for a person', 'amber'],
  customer_request: ['Asked for a person', 'amber'],
};
export const CHANNEL_LABEL: Record<string, string> = {
  link: 'Cart link (SMS)',
  ai_call: 'AI voice call',
  human: 'Human closer',
  code: 'Discount code',
};
export const CONVO_OUTCOME: Record<string, [string, Tone]> = {
  replied: ['Replied', 'blue'],
  stop: ['STOP', 'red'],
  talked: ['Talked', 'green'],
  voicemail: ['Voicemail', 'grey'],
  no_answer: ['No answer', 'grey'],
};

/** Timeline event → icon (decorative; the label carries the meaning). */
export const EVENT_ICON: Record<string, LucideIcon> = {
  created: ShoppingCart,
  started: BellRing,
  holdout: PauseCircle,
  sms_queued: MessageSquare,
  sms_sent: MessageSquare,
  sms_failed: XCircle,
  sms_cancelled: XCircle,
  sms_deferred_quiet_hours: Moon,
  deferred_quiet_hours: Moon,
  step_skipped: SkipForward,
  call_routed: CalendarClock,
  call_dialing: Phone,
  call_answered: PhoneCall,
  call_outcome: PhoneOff,
  call_ended: PhoneOff,
  call_voicemail_hangup: Voicemail,
  call_deferred_gap: Clock,
  call_deferred_quiet_hours: Moon,
  call_cancelled: PhoneMissed,
  discount_issued: Tag,
  link_clicked: MousePointerClick,
  reply_received: MessageSquareReply,
  opted_out: Ban,
  human_requested: Hand,
  human_claimed: UserRound,
  human_outcome: UserRound,
  recovered: CheckCircle2,
  expired: Clock,
  cancelled: CheckCircle2,
  credit_evaluated: CreditCard,
  paused_wallet_empty: PauseCircle,
  fast_forwarded: SkipForward,
  fast_forward_blocked: Moon,
  previewed_at_window: SkipForward,
  checkout_merged: ShoppingCart,
};

/** Call outcome → icon + tone. */
export const OUTCOME_ICON: Record<string, [LucideIcon, Tone]> = {
  will_complete: [CheckCircle2, 'green'],
  link_sent: [Link2, 'green'],
  discount_sent: [Tag, 'green'],
  handoff: [Hand, 'amber'],
  opted_out: [Ban, 'red'],
  not_interested: [XCircle, 'grey'],
  no_decision: [PhoneOff, 'grey'],
  voicemail_hangup: [Voicemail, 'grey'],
  error: [XCircle, 'red'],
};
