import { z } from 'zod';

const settingsShape = {
  simulatedMode: z.boolean(),
  sms1DelayMin: z.number().int().min(5).max(1440),
  voiceDelayMin: z.number().int().min(10).max(4320),
  sms2DelayMin: z.number().int().min(30).max(10080),
  journeyTtlMin: z.number().int().min(60).max(20160),
  discountPercent: z.number().int().min(1).max(50),
  holdoutPercent: z.number().int().min(0).max(50),
  humanThresholdMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
};

export const DEFAULT_JOURNEY_SETTINGS = {
  simulatedMode: true,
  sms1DelayMin: 30,
  voiceDelayMin: 120,
  sms2DelayMin: 1440,
  journeyTtlMin: 4320,
  discountPercent: 10,
  holdoutPercent: 10,
  humanThresholdMinor: 20000,
} as const;

export const JourneySettings = z.object({
  simulatedMode: settingsShape.simulatedMode.default(DEFAULT_JOURNEY_SETTINGS.simulatedMode),
  sms1DelayMin: settingsShape.sms1DelayMin.default(DEFAULT_JOURNEY_SETTINGS.sms1DelayMin),
  voiceDelayMin: settingsShape.voiceDelayMin.default(DEFAULT_JOURNEY_SETTINGS.voiceDelayMin),
  sms2DelayMin: settingsShape.sms2DelayMin.default(DEFAULT_JOURNEY_SETTINGS.sms2DelayMin),
  journeyTtlMin: settingsShape.journeyTtlMin.default(DEFAULT_JOURNEY_SETTINGS.journeyTtlMin),
  discountPercent: settingsShape.discountPercent.default(DEFAULT_JOURNEY_SETTINGS.discountPercent),
  holdoutPercent: settingsShape.holdoutPercent.default(DEFAULT_JOURNEY_SETTINGS.holdoutPercent),
  humanThresholdMinor: settingsShape.humanThresholdMinor.default(
    DEFAULT_JOURNEY_SETTINGS.humanThresholdMinor,
  ),
});
export type JourneySettings = z.infer<typeof JourneySettings>;

const ordered = (s: Partial<JourneySettings>) => {
  const seq = [s.sms1DelayMin, s.voiceDelayMin, s.sms2DelayMin, s.journeyTtlMin].filter(
    (v): v is number => v !== undefined,
  );
  return seq.every((v, i) => i === 0 || v > seq[i - 1]!);
};

/** Partial update; the server re-validates the merged result too. */
export const JourneySettingsUpdate = z
  .object(
    Object.fromEntries(Object.entries(settingsShape).map(([k, v]) => [k, v.optional()])) as {
      [K in keyof typeof settingsShape]: z.ZodOptional<(typeof settingsShape)[K]>;
    },
  )
  .strict()
  .refine(ordered, { message: 'delays must increase: sms1 < voice < sms2 < ttl' });
export type JourneySettingsUpdate = z.infer<typeof JourneySettingsUpdate>;
export const isOrderedSettings = ordered;

export const E164 = z.string().regex(/^\+[1-9]\d{6,14}$/, 'E.164 phone required');

export const ManualConsentBody = z
  .object({
    phone: E164,
    channel: z.enum(['sms', 'voice']),
    action: z.enum(['granted', 'revoked']),
    note: z.string().trim().min(3).max(500),
  })
  .strict();

const ConsentBasis = z.enum(['explicit', 'attestation', 'suppressed']).nullable();
export const ConsentState = z.object({
  phone: z.string(),
  sms: z.enum(['granted', 'revoked', 'none']),
  smsBasis: ConsentBasis,
  voice: z.enum(['granted', 'revoked', 'none']),
  voiceBasis: ConsentBasis,
});

/** Merchant attestation (mirrors iSellForYou): confirmed once, versioned statement. */
export const VOICE_ATTESTATION_STATEMENTS = {
  v1:
    "I confirm that the checkout and signup forms of my store collect the customer's explicit consent " +
    'to be contacted by phone call, including by an automated AI voice assistant, about their cart, ' +
    'and that this consent is collected together with SMS marketing consent.',
} as const;
export const VoiceAttestationBody = z
  .object({ accept: z.boolean(), statementVersion: z.enum(['v1']) })
  .strict();
export const VoiceAttestationState = z.object({
  attested: z.boolean(),
  attestedAt: z.string().nullable(),
  statementVersion: z.string().nullable(),
  statement: z.string(),
});
export type VoiceAttestationState = z.infer<typeof VoiceAttestationState>;
export type ConsentState = z.infer<typeof ConsentState>;

export const JourneyStatus = z.enum([
  'scheduled',
  'active',
  'holdout',
  'recovered',
  'expired',
  'opted_out',
  'cancelled',
]);

/** Lists show who and what, not contact data: first name + cart contents. */
export const ShopperInfo = z.object({
  firstName: z.string().nullable(),
  itemCount: z.number().int(),
  items: z.array(z.string()),
  /** IANA zone used by the quiet-hours gate (null if unknown): UI shows times in it. */
  timeZone: z.string().nullable(),
});
export type ShopperInfo = z.infer<typeof ShopperInfo>;

export const JourneySummary = z.object({
  id: z.string().uuid(),
  status: JourneyStatus,
  isHoldout: z.boolean(),
  nextStep: z.string().nullable(),
  nextStepAt: z.string().nullable(),
  startedAt: z.string(),
  expiresAt: z.string(),
  checkout: z.object({
    externalId: z.string(),
    source: z.string(),
    totalMinor: z.number().nullable(),
    currency: z.string().nullable(),
    phoneMasked: z.string().nullable(),
  }),
  shopper: ShopperInfo,
  /** What reached the shopper so far: texts sent, human link clicks, calls placed. */
  contacts: z.object({
    texts: z.number().int(),
    clicks: z.number().int(),
    calls: z.number().int(),
  }),
});
export type JourneySummary = z.infer<typeof JourneySummary>;

export const JourneyEvent = z.object({
  id: z.number(),
  journeyId: z.string().uuid(),
  type: z.string(),
  detail: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
export type JourneyEvent = z.infer<typeof JourneyEvent>;

export const JourneysResponse = z.object({ journeys: z.array(JourneySummary) });
export type JourneysResponse = z.infer<typeof JourneysResponse>;
export const JourneyDetailResponse = z.object({
  journey: JourneySummary,
  events: z.array(JourneyEvent),
});
export type JourneyDetailResponse = z.infer<typeof JourneyDetailResponse>;

export const HumanQueueResponse = z.object({
  tasks: z.array(
    z.object({
      id: z.string().uuid(),
      journeyId: z.string().uuid(),
      reason: z.string(),
      status: z.string(),
      notBefore: z.string(),
      notAfter: z.string(),
      phoneMasked: z.string(),
      claimedBy: z.string().nullable(),
      attempts: z.number().int(),
      totalMinor: z.number().nullable(),
      currency: z.string().nullable(),
      shopper: ShopperInfo,
    }),
  ),
});
export type HumanQueueResponse = z.infer<typeof HumanQueueResponse>;

/** Demo reply as the shopper: by phone, or by journey (the server resolves the phone, so the UI never needs it). */
export const SimulateInboundBody = z.union([
  z.object({ phone: E164, body: z.string().min(1).max(1600) }).strict(),
  z.object({ journeyId: z.string().uuid(), body: z.string().min(1).max(1600) }).strict(),
]);

export const CallSummary = z.object({
  id: z.string().uuid(),
  journeyId: z.string().uuid(),
  mode: z.enum(['ai', 'human_bridge']),
  provider: z.enum(['simulated', 'twilio']),
  status: z.string(),
  outcome: z.string().nullable(),
  turns: z.number().int(),
  phoneMasked: z.string(),
  createdAt: z.string(),
  shopper: ShopperInfo,
});
export type CallSummary = z.infer<typeof CallSummary>;
export const CallsResponse = z.object({ calls: z.array(CallSummary) });
export type CallsResponse = z.infer<typeof CallsResponse>;
export const CallDetailResponse = z.object({
  call: CallSummary,
  turns: z.array(
    z.object({
      seq: z.number(),
      speaker: z.enum(['agent', 'customer', 'system']),
      text: z.string(),
      at: z.string(),
    }),
  ),
});
export type CallDetailResponse = z.infer<typeof CallDetailResponse>;
export const VoiceTurnResponse = z.object({
  say: z.string().nullable(),
  gather: z.boolean(),
  hangup: z.boolean(),
});
export type VoiceTurnResponse = z.infer<typeof VoiceTurnResponse>;
export const ClaimResponse = z.object({
  taskId: z.string().uuid(),
  phone: z.string(),
  cart: z.object({
    totalMinor: z.number().nullable(),
    currency: z.string().nullable(),
    recoveryUrl: z.string().nullable(),
  }),
  consent: z.object({ sms: z.string(), voice: z.string() }).passthrough(),
});
export type ClaimResponse = z.infer<typeof ClaimResponse>;

/* --------------------------------- billing --------------------------------- */
export const TopupBody = z
  .object({
    amountMajor: z.union([z.literal(50), z.literal(100), z.literal(250), z.literal(500)]),
    simulated: z.boolean().optional(),
  })
  .strict();
export const BillingSettingsBody = z
  .object({ feePercent: z.number().min(0).max(50).multipleOf(0.01) })
  .strict();
export const WalletResponse = z.object({
  currency: z.string(),
  balanceMinor: z.number(),
  debtMinor: z.number(),
  paused: z.boolean(),
});
export type WalletResponse = z.infer<typeof WalletResponse>;
export const LedgerResponse = z.object({
  entries: z.array(
    z.object({
      id: z.string().uuid(),
      kind: z.enum(['topup', 'fee', 'fee_reversal']),
      description: z.string(),
      walletAmountMinor: z.number(),
      currency: z.string(),
      fx: z.record(z.string(), z.unknown()).nullable(),
      createdAt: z.string(),
    }),
  ),
});
export type LedgerResponse = z.infer<typeof LedgerResponse>;
export const CreditsResponse = z.object({
  credits: z.array(
    z.object({
      id: z.string().uuid(),
      orderExternalId: z.string(),
      status: z.enum(['pending', 'credited', 'not_credited']),
      reasons: z.array(z.string()),
      orderAmountMinor: z.number().nullable(),
      orderCurrency: z.string().nullable(),
      feeMinor: z.number().nullable(),
      feeCurrency: z.string().nullable(),
      reversedFeeMinor: z.number(),
      taggedOnShopify: z.boolean(),
      evaluatedAt: z.string().nullable(),
    }),
  ),
});
export type CreditsResponse = z.infer<typeof CreditsResponse>;
export const IncrementalityQuery = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .strict()
  .refine((q) => q.from <= q.to, { message: 'from must be <= to' });
const Arm = z.object({
  journeys: z.number(),
  converted: z.number(),
  rate: z.number().nullable(),
  ci95: z.tuple([z.number(), z.number()]),
});
export const IncrementalityReport = z.object({
  from: z.string(),
  to: z.string(),
  method: z.string(),
  treated: Arm,
  holdout: Arm,
  lift: z.object({
    absolute: z.number().nullable(),
    ci95: z.tuple([z.number(), z.number()]).nullable(),
    relative: z.number().nullable(),
    pValue: z.number().nullable(),
  }),
  revenue: z.object({
    currency: z.string(),
    treatedPerJourneyMinor: z.number().nullable(),
    holdoutPerJourneyMinor: z.number().nullable(),
    incrementalMinor: z.number().nullable(),
    feesBilledMinor: z.number(),
    unconvertedOrders: z.number(),
  }),
  significant: z.boolean(),
  insufficientData: z.boolean(),
  excludedOpenWindows: z.number(),
});
export type IncrementalityReport = z.infer<typeof IncrementalityReport>;
