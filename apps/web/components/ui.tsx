import type { ReactNode } from 'react';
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

export type Tone = 'green' | 'amber' | 'grey' | 'red';

export function Chip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`chip chip-${tone}`}>{children}</span>;
}

/** Journey status → plain words + colour (recovered green, working amber, holdout grey, stopped red). */
export const JOURNEY_STATUS: Record<string, [string, Tone]> = {
  scheduled: ['Waiting', 'amber'],
  active: ['Working on it', 'amber'],
  holdout: ['Holdout', 'grey'],
  recovered: ['Recovered', 'green'],
  expired: ['Ended, no order', 'grey'],
  opted_out: ['Opted out', 'red'],
  cancelled: ['Bought first', 'green'],
};

export function journeyChip(status: string, isHoldout: boolean) {
  const [label, tone] = isHoldout
    ? JOURNEY_STATUS.holdout!
    : (JOURNEY_STATUS[status] ?? [status, 'grey' as Tone]);
  return <Chip tone={tone}>{label}</Chip>;
}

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

export function Icon({ of: I, className = 'h-4 w-4' }: { of: LucideIcon; className?: string }) {
  return <I aria-hidden="true" className={className} strokeWidth={2} />;
}

/** "Maria, 3 items" — who and what, never contact data. */
export function shopperLine(s: { firstName: string | null; itemCount: number }) {
  const items = `${s.itemCount} item${s.itemCount === 1 ? '' : 's'}`;
  return s.firstName ? `${s.firstName}, ${items}` : items;
}
