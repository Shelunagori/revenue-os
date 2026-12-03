/**
 * Deterministic demo seed (Phase 6).
 *
 * Every journey is simulated in memory with the SAME pure functions the live
 * engine uses (holdout hash, quiet hours, consent, fee/FX math, credit rules),
 * then bulk-inserted through the app role (RLS applies even to seeding).
 * `verifySeed` re-checks every business invariant in SQL afterwards.
 *
 * Dates are relative to `now`; journeys whose 72h window is still open are
 * left in flight so the live ticker continues them.
 * Phones use officially fictional ranges (US/CA 555-01XX, UK Ofcom drama
 * landlines, FR ARCEP fiction ranges); emails use example.com.
 */
import { createHash, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { sql } from 'kysely';
import { withContext, type Db, type Tx } from '../db/client.js';
import { WEBHOOK_TOPICS } from '../modules/shopify/client.js';
import {
  candidateZones,
  isAllowedAt,
  nextAllowedAt,
  windowEnd,
} from '../modules/compliance/quiet-hours.js';
import { phoneHash } from '../modules/compliance/consent.js';
import { feeFor, proportionalReversal } from '../modules/billing/fees.js';
import { convertMinor } from '../modules/billing/fx.js';
import { holdoutBucket } from '../modules/journeys/holdout.js';
import { openingLine } from '../modules/voice/agent.js';

/* --------------------------------- types --------------------------------- */

export interface SeedOptions {
  merchants: number;
  checkouts: number;
  seed: number;
  now: Date;
  piiPepper: string;
  encryptionKey: string;
}

type Country = 'US' | 'GB' | 'FR' | 'CA';

export interface MerchantSpec {
  index: number;
  tenantId: string;
  ownerId: string;
  name: string;
  slug: string;
  country: Country;
  currency: 'USD' | 'GBP' | 'EUR' | 'CAD';
  platform: 'shopify' | 'generic';
  demoLogin: boolean;
  checkouts: number;
  feeBps: number;
  /** Carts at or above this go to a human closer (also written to tenant_settings). */
  closerThresholdMinor: number;
}

export interface SeedResult {
  demoTenantId: string;
  operatorUserId: string;
  merchants: { tenantId: string; name: string; country: Country }[];
}

export const DEMO_MERCHANT_EMAIL = 'demo@revenue-os.dev';
export const DEMO_OPERATOR_EMAIL = 'ops@revenue-os.dev';
export const DEFAULT_SEED = { merchants: 25, checkouts: 20_000, seed: 42 };

/* ------------------------------ randomness ------------------------------- */

function rngFor(...parts: (string | number)[]) {
  let a = createHash('sha256').update(parts.join(':')).digest().readUInt32BE(0);
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = ReturnType<typeof rngFor>;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const chance = (r: Rng, p: number) => r() < p;
const between = (r: Rng, lo: number, hi: number) => lo + (hi - lo) * r();
const uuidFrom = (...parts: (string | number)[]) => {
  const h = createHash('sha256').update(parts.join(':')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const token = (r: Rng, n: number, chars = ALNUM) =>
  Array.from({ length: n }, () => chars[Math.floor(r() * chars.length)]).join('');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/* ------------------------------ merchants -------------------------------- */

const US_STORES = [
  ['Brickell Bike Supply', 'FL'],
  ['Coral Gables Candle Co.', 'FL'],
  ['Wynwood Wall Prints', 'FL'],
  ['Biscayne Swimwear', 'FL'],
  ['Little Havana Coffee Roasters', 'FL'],
  ['South Beach Sandals', 'FL'],
  ['Austin Hot Sauce Lab', 'TX'],
  ['Brooklyn Bagel Box', 'NY'],
  ['Chicago Pizza Stone Co.', 'IL'],
  ['Seattle Rain Gear', 'WA'],
  ['Denver Trail Packs', 'CO'],
  ['Nashville Guitar Strings', 'TN'],
  ['Phoenix Cactus Plants', 'AZ'],
  ['Boston Tea Tins', 'MA'],
  ['Portland Bike Bells', 'OR'],
  ['Atlanta Peach Preserves', 'GA'],
  ['San Diego Surf Wax', 'CA'],
  ['Napa Wine Accessories', 'CA'],
  ['Savannah Linen House', 'GA'],
  ['Key Biscayne Kite Shop', 'FL'],
] as const;
const OTHER_STORES = [
  ['Camden Vinyl Co.', 'GB'],
  ['Atelier Lyon Ceramique', 'FR'],
  ['Vancouver Maple Goods', 'CA'],
  ['Leeds Wool Mill', 'GB'],
  ['Paris Bougies', 'FR'],
] as const;

const CURRENCY: Record<Country, MerchantSpec['currency']> = {
  US: 'USD',
  GB: 'GBP',
  FR: 'EUR',
  CA: 'CAD',
};

export function merchantSpecs(
  o: Pick<SeedOptions, 'merchants' | 'checkouts' | 'seed'>,
): MerchantSpec[] {
  const nOther = Math.max(o.merchants >= 5 ? 1 : 0, Math.round(o.merchants * 0.2));
  const nUs = o.merchants - nOther;
  const rows = [
    ...US_STORES.slice(0, nUs).map(([n]) => [n, 'US'] as const),
    ...OTHER_STORES.slice(0, nOther).map(([n, c]) => [n, c] as const),
  ];
  const r = rngFor(o.seed, 'merchants');
  // uneven sizes: a few big stores, many small ones (sums to o.checkouts); the demo store
  // (index 0) is ~1.5x the average store (1.8 vs mean 1.2), big enough to read well
  const weights = rows.map((_, i) => (i === 0 ? 1.8 : 0.4 + r() * 1.6));
  const total = weights.reduce((a, b) => a + b, 0);
  return rows.map(([name, country], i) => {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    return {
      index: i,
      tenantId: uuidFrom(o.seed, 'tenant', i),
      ownerId: uuidFrom(o.seed, 'owner', i),
      name,
      slug,
      country: country as Country,
      currency: CURRENCY[country as Country],
      platform: i === 0 || r() < 0.7 ? 'shopify' : 'generic',
      demoLogin: i === 0,
      checkouts: Math.max(20, Math.round((o.checkouts * weights[i]!) / total)),
      // the demo store uses the documented default (15%); one in five others negotiated 12%
      feeBps: r() < 0.2 && i !== 0 ? 1200 : 1500,
      // the demo store sells mostly accessories: $120 keeps a few big carts for the closers
      closerThresholdMinor: i === 0 ? 12000 : 20000,
    };
  });
}

/**
 * Stores grow: checkout density ramps up exponentially over the 60-day window,
 * f(x) ∝ e^(GROWTH·x) on x ∈ [0, 1], i.e. about +20% week over week (a store that
 * installed the app two months ago and is still ramping up consent collection).
 * Stratified inverse CDF (checkout i lands in its own slice of the curve), so weekly
 * volume follows the trend instead of noise, at exactly one random draw per checkout.
 */
export const GROWTH = Math.log(1.2) * (60 / 7);
export function growthCurve(u: number, k = GROWTH): number {
  if (k === 0) return u;
  return Math.log(1 + u * Math.expm1(k)) / k;
}

/** Products per store category: [title, min price, max price] in minor units, optional weight (default 1). */
type Product = readonly [string, number, number, number?];
const CATALOGS: [RegExp, Product[]][] = [
  [
    /bike bells/i,
    [
      ['Brass Bell', 1400, 2400],
      ['Ding-Dong Bell', 1200, 2000],
      ['Mini Bell', 900, 1500],
      ['Bell Gift Box', 2500, 4000],
    ],
  ],
  [
    /bike/i,
    [
      ['Helmet', 4500, 9000],
      ['Front & Rear Lights', 2500, 6000],
      ['U-Lock', 3500, 8000],
      ['Road Bike', 59900, 99900, 0.03],
      ['Commuter Bike', 44900, 69900, 0.04],
      ['Saddle Bag', 2500, 4500],
      ['Floor Pump', 3000, 5500],
      ['Inner Tube 2-Pack', 1200, 2000],
    ],
  ],
  [
    /candle|bougies/i,
    [
      ['Soy Candle', 2200, 3800],
      ['Three-Wick Candle', 3800, 5500],
      ['Wax Melts', 1200, 1800],
      ['Candle Snuffer', 1500, 2500],
      ['Reed Diffuser', 2800, 4200],
    ],
  ],
  [
    /prints/i,
    [
      ['Art Print 12×16', 3500, 6000],
      ['Framed Print', 9000, 16000],
      ['Poster Set', 4500, 7000],
      ['Postcard Pack', 1200, 2000],
    ],
  ],
  [
    /swimwear/i,
    [
      ['Bikini Set', 6500, 11000],
      ['One-Piece Swimsuit', 7500, 12500],
      ['Board Shorts', 4500, 7000],
      ['Beach Towel', 3000, 4500],
      ['Cover-Up', 4000, 6500],
    ],
  ],
  [
    /coffee/i,
    [
      ['Whole Bean 12 oz', 1600, 2200],
      ['Espresso Blend 2 lb', 3400, 4200],
      ['Pour-Over Kit', 3500, 6000],
      ['Subscription Box', 4500, 6500],
      ['Travel Mug', 2200, 3200],
    ],
  ],
  [
    /sandals/i,
    [
      ['Leather Sandals', 6500, 11000],
      ['Flip-Flops', 2500, 4000],
      ['Slide Sandals', 4500, 7000],
      ['Sandal Care Kit', 1500, 2200],
    ],
  ],
  [
    /hot sauce/i,
    [
      ['Habanero Sauce', 900, 1400],
      ['Ghost Pepper Sauce', 1100, 1600],
      ['Hot Sauce Trio', 2800, 3800],
      ['Chili Crisp', 1200, 1600],
      ['Gift Crate', 4500, 6500],
    ],
  ],
  [
    /bagel/i,
    [
      ['Dozen Bagels', 2400, 3200],
      ['Cream Cheese Trio', 1500, 2200],
      ['Bagel Brunch Box', 5500, 7500],
      ['Everything Seasoning', 800, 1200],
    ],
  ],
  [
    /pizza stone/i,
    [
      ['Pizza Stone 15"', 4500, 6500],
      ['Pizza Peel', 3000, 4500],
      ['Pizza Steel', 8500, 12000],
      ['Rocker Cutter', 2200, 3200],
    ],
  ],
  [
    /rain gear/i,
    [
      ['Rain Jacket', 9500, 16000],
      ['Waterproof Boots', 8500, 13000],
      ['Compact Umbrella', 2500, 4000],
      ['Rain Pants', 6000, 9000],
    ],
  ],
  [
    /trail packs/i,
    [
      ['Daypack 24L', 7500, 11000],
      ['Hydration Pack', 6500, 9500],
      ['Trekking Poles', 5500, 8500],
      ['Rain Cover', 2000, 3000],
    ],
  ],
  [
    /guitar/i,
    [
      ['Acoustic Strings', 1000, 1600],
      ['Electric Strings 3-Pack', 2200, 3000],
      ['Capo', 1500, 2500],
      ['Picks 12-Pack', 600, 900],
      ['Clip-On Tuner', 1800, 2800],
    ],
  ],
  [
    /cactus/i,
    [
      ['Golden Barrel Cactus', 2500, 4500],
      ['Succulent Trio', 2800, 4000],
      ['Terracotta Pot', 1500, 3000],
      ['Cactus Soil Mix', 1000, 1600],
    ],
  ],
  [
    /tea/i,
    [
      ['Earl Grey Tin', 1400, 2000],
      ['Matcha 30 g', 2400, 3400],
      ['Tea Sampler', 3200, 4500],
      ['Glass Teapot', 3500, 5500],
    ],
  ],
  [
    /preserves/i,
    [
      ['Peach Preserves', 900, 1300],
      ['Fig Jam', 1000, 1400],
      ['Preserves Gift Set', 3800, 5200],
      ['Honey Jar', 1200, 1800],
    ],
  ],
  [
    /surf/i,
    [
      ['Surf Wax 4-Pack', 1200, 1800],
      ['Wax Comb', 500, 900],
      ['Leash', 3000, 4500],
      ['Traction Pad', 4000, 6000],
    ],
  ],
  [
    /wine/i,
    [
      ['Wine Aerator', 2500, 4000],
      ['Corkscrew', 2000, 4500],
      ['Decanter', 4500, 9000],
      ['Wine Glasses Set of 4', 4800, 7500],
    ],
  ],
  [
    /linen/i,
    [
      ['Linen Sheet Set', 18000, 26000],
      ['Duvet Cover', 14000, 22000],
      ['Linen Napkins Set', 3800, 5500],
      ['Throw Blanket', 9000, 14000],
    ],
  ],
  [
    /kite/i,
    [
      ['Delta Kite', 3500, 6000],
      ['Stunt Kite', 8500, 14000],
      ['Kite Line 300 ft', 1500, 2500],
      ['Kids Kite', 2000, 3000],
    ],
  ],
  [
    /vinyl/i,
    [
      ['LP Record', 2200, 3500],
      ['Record Sleeves 50', 1200, 1800],
      ['Turntable Mat', 1800, 2800],
      ['Record Brush', 1500, 2500],
    ],
  ],
  [
    /ceramique/i,
    [
      ['Stoneware Mug', 2800, 4200],
      ['Serving Bowl', 5500, 8500],
      ['Dinner Plate Set', 9000, 14000],
      ['Vase', 4500, 7500],
    ],
  ],
  [
    /maple/i,
    [
      ['Maple Syrup 500 ml', 1600, 2400],
      ['Maple Butter', 1200, 1800],
      ['Maple Gift Box', 4200, 6000],
      ['Maple Candy', 900, 1400],
    ],
  ],
  [
    /wool/i,
    [
      ['Wool Scarf', 4500, 7000],
      ['Wool Blanket', 12000, 18000],
      ['Knitting Yarn 5-Pack', 3500, 5000],
      ['Wool Socks', 1800, 2800],
    ],
  ],
];
const GENERIC: Product[] = [
  ['Gift Card', 2500, 10000],
  ['Starter Kit', 3000, 6000],
  ['Gift Set', 4000, 8000],
  ['Refill', 1500, 3000],
];
export function catalogFor(storeName: string): Product[] {
  const list = CATALOGS.find(([re]) => re.test(storeName))?.[1] ?? GENERIC;
  // non-breaking hyphens, so "U‑Lock" never wraps as "U-" / "Lock"
  return list.map(([t, lo, hi, w]) => [t.replace(/-/g, '\u2011'), lo, hi, w] as const);
}

/** Weighted pick with exactly one random draw (same as `pick`), so the seed keeps its shape. */
function pickProduct(r: Rng, xs: readonly Product[]): Product {
  const total = xs.reduce((s, p) => s + (p[3] ?? 1), 0);
  let x = r() * total;
  for (const p of xs) {
    x -= p[3] ?? 1;
    if (x < 0) return p;
  }
  return xs[xs.length - 1]!;
}

/* ------------------------------- customers ------------------------------- */

const US_AREAS: [string, string][] = [
  ['305', 'FL'],
  ['786', 'FL'],
  ['212', 'NY'],
  ['312', 'IL'],
  ['512', 'TX'],
  ['206', 'WA'],
  ['303', 'CO'],
  ['615', 'TN'],
  ['602', 'AZ'],
  ['617', 'MA'],
  ['503', 'OR'],
  ['404', 'GA'],
  ['619', 'CA'],
  ['707', 'CA'],
];
const FIRST = [
  'Maria',
  'James',
  'Sofia',
  'Daniel',
  'Camila',
  'Michael',
  'Valentina',
  'David',
  'Isabella',
  'Chris',
  'Lucia',
  'Ryan',
  'Emma',
  'Diego',
  'Olivia',
  'Noah',
  'Ava',
  'Mateo',
  'Mia',
  'Ethan',
];

interface Customer {
  id: string;
  externalId: string;
  phone: string | null;
  email: string;
  firstName: string;
  countryCode: Country;
  province: string | null;
  smsConsent: boolean;
  voiceExplicit: boolean;
}

function fictionalPhone(
  r: Rng,
  country: Country,
  used: Set<string>,
): { phone: string; province: string | null } | null {
  for (let tries = 0; tries < 50; tries++) {
    let phone: string;
    let province: string | null = null;
    if (country === 'US') {
      const [area, st] = pick(r, US_AREAS);
      phone = `+1${area}55501${String(Math.floor(r() * 100)).padStart(2, '0')}`;
      province = st;
    } else if (country === 'CA') {
      const area = pick(r, ['604', '778']);
      phone = `+1${area}55501${String(Math.floor(r() * 100)).padStart(2, '0')}`;
      province = 'BC';
    } else if (country === 'GB') {
      const pre = pick(r, ['2079460', '1134960', '1214960']);
      phone = `+44${pre}${String(Math.floor(r() * 1000)).padStart(3, '0')}`;
    } else {
      phone = `+3363998${String(Math.floor(r() * 10000)).padStart(4, '0')}`;
    }
    if (!used.has(phone)) {
      used.add(phone);
      return { phone, province };
    }
  }
  return null; // pool exhausted: customer without phone (email only)
}

/* -------------------------------- FX ------------------------------------- */

const BASE_PER_EUR: Record<string, number> = { USD: 1.08, GBP: 0.85, CAD: 1.47 };
function fxForDay(seed: number, day: string): Record<string, number> {
  const r = rngFor(seed, 'fx', day);
  return Object.fromEntries(
    Object.entries(BASE_PER_EUR).map(([c, v]) => [
      c,
      Math.round(v * (1 + (r() - 0.5) * 0.02) * 1e6) / 1e6,
    ]),
  );
}
const dayOf = (t: Date) => t.toISOString().slice(0, 10);

/* --------------------------- row accumulators ---------------------------- */

interface Rows {
  customers: Record<string, unknown>[];
  checkouts: Record<string, unknown>[];
  orders: Record<string, unknown>[];
  consent: Record<string, unknown>[];
  journeys: Record<string, unknown>[];
  events: Record<string, unknown>[];
  outbound: Record<string, unknown>[];
  inbound: Record<string, unknown>[];
  links: Record<string, unknown>[];
  clicks: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
  calls: Record<string, unknown>[];
  turns: Record<string, unknown>[];
  codes: Record<string, unknown>[];
  credits: Record<string, unknown>[];
  refunds: Record<string, unknown>[];
  topups: Record<string, unknown>[];
  entries: {
    id: string;
    kind: 'topup' | 'fee' | 'fee_reversal';
    key: string;
    description: string;
    orderId: string | null;
    fx: unknown;
    walletDelta: number;
    counter: string;
    at: Date;
  }[];
  webhookEvents: Record<string, unknown>[];
}
const emptyRows = (): Rows => ({
  customers: [],
  checkouts: [],
  orders: [],
  consent: [],
  journeys: [],
  events: [],
  outbound: [],
  inbound: [],
  links: [],
  clicks: [],
  tasks: [],
  calls: [],
  turns: [],
  codes: [],
  credits: [],
  refunds: [],
  topups: [],
  entries: [],
  webhookEvents: [],
});

const HUMAN_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)';
void HUMAN_UA;

/* ------------------------------ simulation ------------------------------- */

const SMS_TEXT = (store: string, link: string) =>
  `${store}: You left something in your cart. Complete your order here: ${link} Reply STOP to opt out.`;
const SMS2_TEXT = (store: string, pct: number, code: string, until: Date, link: string) =>
  `${store}: Still thinking it over? Here is ${pct}% off, one use, valid until ${until.toISOString().slice(0, 10)}: ${code} ${link} Reply STOP to opt out.`;

/** Builds every row for one merchant. Pure apart from `now`. */
export function simulateMerchant(
  m: MerchantSpec,
  o: SeedOptions,
  linkBase: string,
  variant = 0,
): Rows {
  const rows = emptyRows();
  const r = rngFor(o.seed, variant ? `m${variant}` : 'm', m.index);
  const now = o.now;
  const start = new Date(now.getTime() - 60 * DAY);
  const attestedAt = new Date(now.getTime() - 120 * DAY);
  const holdoutPct = 10;
  const thresholdMinor = m.closerThresholdMinor;

  // customers: repeat buyers exist (pool smaller than checkouts)
  const usedPhones = new Set<string>();
  const pool: Customer[] = [];
  const poolSize = Math.max(10, Math.round(m.checkouts * 0.75));
  for (let i = 0; i < poolSize; i++) {
    const p = fictionalPhone(r, m.country, usedPhones);
    const first = pick(r, FIRST);
    pool.push({
      id: randomUUID(),
      externalId: `cus_${m.index}_${i}`,
      phone: chance(r, 0.93) ? (p?.phone ?? null) : null,
      email: `${first.toLowerCase()}.${m.index}.${i}@example.com`,
      firstName: first,
      countryCode: m.country,
      province: p?.province ?? null,
      smsConsent: chance(r, 0.72),
      voiceExplicit: m.platform === 'generic' && chance(r, 0.55),
    });
  }

  // checkouts spread over 60 days, mostly in customers' daytime
  type Planned = {
    t0: Date;
    c: Customer;
    totalMinor: number;
    items: { title: string; quantity: number; unit_price_minor: number }[];
  };
  const planned: Planned[] = [];
  const zonesOf = (c: Customer) =>
    candidateZones({ phoneE164: c.phone, countryCode: c.countryCode, province: c.province });
  const catalog = catalogFor(m.name);
  for (let i = 0; i < m.checkouts; i++) {
    const c = pick(r, pool);
    let t0 = new Date(
      start.getTime() +
        growthCurve((i + r()) / m.checkouts) * (now.getTime() - start.getTime() - 5 * MIN),
    );
    const z = zonesOf(c);
    if (z.length && !isAllowedAt(t0, z) && chance(r, 0.7)) {
      const n = nextAllowedAt(t0, z);
      if (n && n.getTime() + 4 * HOUR < now.getTime()) t0 = new Date(n.getTime() + r() * 4 * HOUR);
    }
    const lines = 1 + Math.floor(r() * 3);
    const items = Array.from({ length: lines }, () => {
      // same two draws per line as before (price position, product), so the rest of the
      // seed keeps its shape; the price band now belongs to the product
      const u = r();
      const [title, lo, hi] = pickProduct(r, catalog);
      const unit = Math.round(Math.exp(Math.log(lo) + u * (Math.log(hi) - Math.log(lo))));
      return {
        title,
        quantity: 1 + (chance(r, 0.2) ? 1 : 0),
        unit_price_minor: unit,
      };
    });
    planned.push({
      t0,
      c,
      totalMinor: items.reduce((s, it) => s + it.unit_price_minor * it.quantity, 0),
      items,
    });
  }
  planned.sort((a, b) => a.t0.getTime() - b.t0.getTime());

  // consent: collected before the customer's first checkout (and after the attestation)
  const firstSeen = new Map<string, Date>();
  const lastCheckout = new Map<string, Date>();
  for (const p of planned) {
    if (!firstSeen.has(p.c.id)) firstSeen.set(p.c.id, p.t0);
    lastCheckout.set(p.c.id, p.t0);
  }
  const smsGrantAt = new Map<string, Date>();
  for (const c of pool) {
    const fs = firstSeen.get(c.id);
    if (!fs) continue;
    rows.customers.push({
      id: c.id,
      tenant_id: m.tenantId,
      source: m.platform,
      external_id: c.externalId,
      email: c.email,
      phone_e164: c.phone,
      first_name: c.firstName,
      country_code: c.countryCode,
      created_at: fs,
      updated_at: fs,
    });
    if (!c.phone) continue;
    const at = new Date(
      Math.max(attestedAt.getTime() + DAY, fs.getTime() - between(r, MIN, 30 * DAY)),
    );
    if (c.smsConsent) {
      smsGrantAt.set(c.id, at);
      rows.consent.push({
        tenant_id: m.tenantId,
        phone_e164: c.phone,
        channel: 'sms',
        action: 'granted',
        source: m.platform === 'shopify' ? 'shopify_sms_marketing' : 'generic_webhook',
        evidence: JSON.stringify({ seeded: true }),
        occurred_at: at,
      });
    }
    if (c.voiceExplicit) {
      rows.consent.push({
        tenant_id: m.tenantId,
        phone_e164: c.phone,
        channel: 'voice',
        action: 'granted',
        source: 'generic_webhook',
        evidence: JSON.stringify({ seeded: true }),
        occurred_at: at,
      });
    }
  }

  const openUntil = new Map<string, number>(); // one open journey per phone
  const stoppedAt = new Map<string, Date>();
  const voiceRevokedAt = new Map<string, Date>(); // "stop calling me" on an earlier call
  const codesUsed = new Set<string>();
  const fxCache = new Map<string, Record<string, number>>();
  const fxOn = (t: Date) => {
    const d = dayOf(t);
    if (!fxCache.has(d)) fxCache.set(d, fxForDay(o.seed, d));
    return fxCache.get(d)!;
  };
  const credited: {
    orderId: string;
    at: Date;
    feeMinor: number;
    orderMinor: number;
    creditId: string;
    currency: string;
  }[] = [];

  for (const [ci, p] of planned.entries()) {
    const c = p.c;
    const checkoutId = randomUUID();
    const extId = `${m.platform === 'shopify' ? '' : 'chk_'}${100000 + ci}`;
    const t0 = p.t0;
    const expires = new Date(t0.getTime() + 72 * HOUR);
    const zones = zonesOf(c);
    const recoveryUrl =
      m.platform === 'shopify'
        ? `https://${m.slug}.myshopify.com/checkouts/${extId}/recover`
        : `https://shop.example/${m.slug}/cart/${extId}`;

    const checkoutRow: Record<string, unknown> = {
      id: checkoutId,
      tenant_id: m.tenantId,
      source: m.platform,
      external_id: extId,
      customer_id: c.id,
      status: m.platform === 'shopify' ? 'open' : 'abandoned',
      email: c.email,
      phone_e164: c.phone,
      country_code: c.countryCode,
      province_code: c.province,
      currency: m.currency,
      total_minor: p.totalMinor,
      line_items: JSON.stringify(p.items),
      recovery_url: recoveryUrl,
      source_created_at: t0,
      source_updated_at: t0,
      created_at: t0,
      updated_at: t0,
    };
    rows.checkouts.push(checkoutRow);

    // One active journey per phone: a second cart inside the first one's window merges into it.
    const key = c.phone ?? c.email;
    if ((openUntil.get(key) ?? 0) > t0.getTime()) continue;

    const bucket = holdoutBucket(m.tenantId, `${m.platform}:${c.externalId}`);
    const isHoldout = bucket < holdoutPct;
    const journeyId = randomUUID();
    openUntil.set(key, expires.getTime());
    const ev = (type: string, at: Date, detail: Record<string, unknown> = {}) =>
      rows.events.push({
        tenant_id: m.tenantId,
        journey_id: journeyId,
        type,
        detail: JSON.stringify(detail),
        created_at: at,
      });
    ev('created', t0, { holdout: isHoldout, bucket });

    // Purchase propensity: natural baseline vs what our contact adds.
    const natural = chance(r, 0.11)
      ? new Date(t0.getTime() + between(r, 2 * MIN, 72 * HOUR))
      : null;
    let purchaseAt: Date | null = natural && natural <= now ? natural : null;
    let viaCode: string | null = null;
    const evidence = { click: null as Date | null, code: false, call: null as Date | null };

    const journey: Record<string, unknown> = {
      id: journeyId,
      tenant_id: m.tenantId,
      checkout_id: checkoutId,
      is_holdout: isHoldout,
      holdout_bucket: bucket,
      started_at: t0,
      expires_at: expires,
      human_requested: false,
      created_at: t0,
      updated_at: t0,
    };

    const startAt = new Date(t0.getTime() + 30 * MIN);
    // bought before our first step -> cancelled (counts as converted in both arms, ITT)
    if (purchaseAt && purchaseAt < startAt) {
      Object.assign(journey, {
        status: 'cancelled',
        next_step: null,
        next_step_at: null,
        ended_at: purchaseAt,
      });
      ev('cancelled', purchaseAt, { reason: 'purchased_before_start' });
    } else if (startAt > now) {
      Object.assign(journey, { status: 'scheduled', next_step: 'start', next_step_at: startAt });
      purchaseAt = null;
    } else if (isHoldout) {
      ev('holdout', startAt, { note: 'no contact; tracked for attribution' });
      if (purchaseAt) {
        Object.assign(journey, {
          status: 'recovered',
          next_step: null,
          next_step_at: null,
          ended_at: purchaseAt,
        });
        ev('recovered', purchaseAt, {});
      } else if (expires <= now) {
        Object.assign(journey, {
          status: 'expired',
          next_step: null,
          next_step_at: null,
          ended_at: expires,
        });
        ev('expired', expires);
      } else
        Object.assign(journey, { status: 'holdout', next_step: 'expire', next_step_at: expires });
    } else {
      // treated: run the steps in time order; stop at purchase or at `now`
      ev('started', startAt);
      let cursor = startAt;
      let ended = false;
      let pendingNext: { step: string; at: Date } | null = null;
      const canSms = (t: Date) =>
        !!c.phone &&
        smsGrantAt.has(c.id) &&
        smsGrantAt.get(c.id)! <= t &&
        !(stoppedAt.get(c.id) && stoppedAt.get(c.id)! <= t);
      const canVoice = (t: Date) => {
        if (!c.phone || (stoppedAt.get(c.id) && stoppedAt.get(c.id)! <= t)) return false;
        if (voiceRevokedAt.get(c.id) && voiceRevokedAt.get(c.id)! <= t) return false;
        if (c.voiceExplicit) return true;
        const g = smsGrantAt.get(c.id);
        return m.platform === 'shopify' && !!g && g >= attestedAt && g <= t; // attestation + Shopify SMS consent
      };
      const sendSms = (step: string, at: Date, body: (link: string) => string) => {
        const tok = token(r, 12);
        const link = `${linkBase}/r/${tok}`;
        const msgId = randomUUID();
        rows.links.push({
          token: tok,
          tenant_id: m.tenantId,
          journey_id: journeyId,
          step,
          target_url: recoveryUrl,
          created_at: at,
        });
        rows.outbound.push({
          id: msgId,
          tenant_id: m.tenantId,
          journey_id: journeyId,
          step,
          to_e164: c.phone,
          body: body(link),
          provider: 'simulated',
          provider_message_id: `SIM${tok}`,
          status: 'delivered',
          created_at: at,
          updated_at: at,
        });
        ev('sms_sent', at, { step, provider: 'simulated' });
        // link-preview bots fetch within seconds; humans click later (or never)
        if (chance(r, 0.35))
          rows.clicks.push({
            tenant_id: m.tenantId,
            token: tok,
            journey_id: journeyId,
            is_bot: true,
            clicked_at: new Date(at.getTime() + between(r, 1000, 9000)),
          });
        if (chance(r, step === 'sms1' ? 0.3 : 0.22)) {
          const clickAt = new Date(at.getTime() + between(r, MIN, 6 * HOUR));
          if (clickAt <= now && clickAt <= expires) {
            rows.clicks.push({
              tenant_id: m.tenantId,
              token: tok,
              journey_id: journeyId,
              is_bot: false,
              clicked_at: clickAt,
            });
            ev('link_clicked', clickAt, { step });
            if (!evidence.click) evidence.click = clickAt;
            if (chance(r, 0.42)) {
              const buy = new Date(clickAt.getTime() + between(r, 2 * MIN, 20 * HOUR));
              if (buy <= now && buy <= expires && (!purchaseAt || buy < purchaseAt))
                purchaseAt = buy;
            }
          }
        }
        // a few people answer STOP (only on their latest cart, keeps the ledger of consent coherent)
        if (
          step === 'sms1' &&
          lastCheckout.get(c.id)?.getTime() === t0.getTime() &&
          chance(r, 0.03)
        ) {
          const stopAt = new Date(at.getTime() + between(r, MIN, 2 * HOUR));
          if (stopAt <= now && (!purchaseAt || stopAt < purchaseAt)) {
            stoppedAt.set(c.id, stopAt);
            rows.inbound.push({
              tenant_id: m.tenantId,
              journey_id: journeyId,
              provider: 'simulated',
              provider_message_id: `SIMIN${token(r, 16)}`,
              from_e164: c.phone,
              body: 'STOP',
              intent: 'opt_out',
              received_at: stopAt,
            });
            for (const channel of ['sms', 'voice']) {
              rows.consent.push({
                tenant_id: m.tenantId,
                phone_e164: c.phone,
                channel,
                action: 'revoked',
                source: 'keyword',
                evidence: JSON.stringify({ keyword: 'STOP' }),
                occurred_at: stopAt,
              });
            }
            ev('reply_received', stopAt, { intent: 'opt_out' });
            return stopAt;
          }
        }
        return null;
      };

      type Step = 'sms1' | 'voice' | 'sms2';
      const plan: [Step, number][] = [
        ['sms1', 30 * MIN],
        ['voice', 2 * HOUR],
        ['sms2', 24 * HOUR],
      ];
      let optedOutAt: Date | null = null;
      for (const [step, offset] of plan) {
        let due = new Date(
          Math.max(t0.getTime() + offset, cursor.getTime() + (step === 'sms1' ? 0 : 30 * MIN)),
        );
        const allowed = nextAllowedAt(due, zones);
        if (!allowed) {
          ev('step_skipped', due, { step, reason: 'unknown_timezone' });
          continue;
        }
        due = allowed;
        if (due >= expires) break;
        if (purchaseAt && purchaseAt <= due) break; // bought before this step
        if (due > now) {
          pendingNext = { step, at: due };
          break;
        }
        cursor = due;
        if (step === 'voice') {
          if (!canVoice(due)) {
            ev('step_skipped', due, { step, reason: 'no_voice_consent' });
            continue;
          }
          const human = p.totalMinor >= thresholdMinor;
          const taskId = randomUUID();
          const notAfter = windowEnd(due, zones) ?? due;
          ev('call_routed', due, {
            target: human ? 'human' : 'ai',
            reason: human ? 'cart_above_threshold' : 'default',
          });
          if (human) {
            const old = now.getTime() - due.getTime() > 6 * HOUR;
            const outcome = old
              ? pick(r, [
                  'reached_will_buy',
                  'reached_not_interested',
                  'no_answer',
                  'voicemail',
                ] as const)
              : null;
            rows.tasks.push({
              id: taskId,
              tenant_id: m.tenantId,
              journey_id: journeyId,
              target: 'human',
              reason: 'cart_above_threshold',
              to_e164: c.phone,
              status: old ? 'done' : 'pending',
              not_before: due,
              not_after: notAfter,
              assigned_user_id: old ? m.ownerId : null,
              claimed_at: old ? new Date(due.getTime() + 20 * MIN) : null,
              outcome,
              notes: null,
              attempts: old ? 1 : 0,
              completed_at: old ? new Date(due.getTime() + 40 * MIN) : null,
              created_at: due,
              updated_at: due,
            });
            if (old) {
              ev('human_outcome', new Date(due.getTime() + 40 * MIN), { outcome });
              if (outcome === 'reached_will_buy') {
                evidence.call = new Date(due.getTime() + 40 * MIN); // outcome recorded (completed_at)
                const buy = new Date(due.getTime() + between(r, 45 * MIN, 8 * HOUR));
                if (
                  buy <= now &&
                  buy <= expires &&
                  (!purchaseAt || buy < purchaseAt) &&
                  chance(r, 0.6)
                )
                  purchaseAt = buy;
              }
            }
            continue;
          }
          const callId = randomUUID();
          const roll = r();
          const outcomeKind = roll < 0.35 ? 'no_answer' : roll < 0.5 ? 'voicemail' : 'answered';
          const callAt = due; // dialed at the (quiet-hours-checked) step time
          let callOutcome: string | null = null;
          let status = 'completed';
          if (outcomeKind === 'no_answer') status = 'no_answer';
          if (outcomeKind === 'voicemail') {
            status = 'voicemail';
            callOutcome = 'voicemail_hangup';
          }
          const answered = outcomeKind === 'answered';
          const answeredAt = answered ? new Date(callAt.getTime() + 15_000) : null;
          if (answered) {
            const a = r();
            callOutcome =
              a < 0.45
                ? 'link_sent'
                : a < 0.65
                  ? 'discount_sent'
                  : a < 0.85
                    ? 'not_interested'
                    : a < 0.95
                      ? 'handoff'
                      : 'opted_out';
            evidence.call = evidence.call ?? answeredAt;
            const lines: [string, string][] = [['agent', openingLine(m.name)]];
            if (callOutcome === 'link_sent')
              lines.push(
                ['customer', 'Oh right, yes. Can you send me the link?'],
                [
                  'agent',
                  "Great, I'll text you a secure link to complete your order. Thanks, goodbye!",
                ],
              );
            if (callOutcome === 'discount_sent')
              lines.push(
                ['customer', 'It was a bit expensive for me.'],
                [
                  'agent',
                  "I can text you a one-time discount code for your cart. I'll send it now. Goodbye!",
                ],
              );
            if (callOutcome === 'not_interested')
              lines.push(
                ['customer', 'No thanks, not right now.'],
                ['agent', 'No problem at all. Thanks for your time, goodbye!'],
              );
            if (callOutcome === 'handoff')
              lines.push(
                ['customer', 'Can I talk to a real person?'],
                [
                  'agent',
                  "Of course. I'll have a member of our team call you back shortly. Goodbye!",
                ],
              );
            if (callOutcome === 'opted_out')
              lines.push(
                ['customer', 'Please stop calling me.'],
                ['agent', "Understood, we won't call you again. Goodbye."],
              );
            // transcripts are kept 30 days: only recent calls still have one
            if (now.getTime() - callAt.getTime() < 30 * DAY) {
              lines.forEach(([speaker, text], i) =>
                rows.turns.push({
                  tenant_id: m.tenantId,
                  call_id: callId,
                  seq: i + 1,
                  speaker,
                  text,
                  created_at: new Date(callAt.getTime() + i * 8000),
                  expires_at: new Date(callAt.getTime() + 30 * DAY),
                }),
              );
            }
            if (callOutcome === 'opted_out') {
              voiceRevokedAt.set(c.id, new Date(callAt.getTime() + 30_000));
              rows.consent.push({
                tenant_id: m.tenantId,
                phone_e164: c.phone,
                channel: 'voice',
                action: 'revoked',
                source: 'voice_request',
                evidence: JSON.stringify({ call_id: callId }),
                occurred_at: new Date(callAt.getTime() + 30_000),
              });
            }
            if (callOutcome === 'handoff') {
              rows.tasks.push({
                id: randomUUID(),
                tenant_id: m.tenantId,
                journey_id: journeyId,
                target: 'human',
                reason: 'ai_handoff',
                to_e164: c.phone,
                status: 'pending',
                not_before: callAt,
                not_after: notAfter,
                assigned_user_id: null,
                claimed_at: null,
                outcome: null,
                notes: null,
                attempts: 0,
                completed_at: null,
                created_at: callAt,
                updated_at: callAt,
              });
              journey.human_requested = true;
            }
            const smsAt = new Date(callAt.getTime() + 2 * MIN);
            if (
              (callOutcome === 'link_sent' || callOutcome === 'discount_sent') &&
              isAllowedAt(smsAt, zones) &&
              canSms(smsAt)
            ) {
              if (callOutcome === 'discount_sent') {
                const code = `BACK10-${token(r, 6, CODE)}`;
                rows.codes.push({
                  id: randomUUID(),
                  tenant_id: m.tenantId,
                  journey_id: journeyId,
                  code,
                  percent: 10,
                  provider: 'local',
                  provider_ref: null,
                  status: 'issued',
                  expires_at: expires,
                  redeemed_order_id: null,
                  created_at: smsAt,
                });
                sendSms('call_discount', smsAt, (l) => SMS2_TEXT(m.name, 10, code, expires, l));
                if (chance(r, 0.3)) {
                  const buy = new Date(smsAt.getTime() + between(r, 5 * MIN, 10 * HOUR));
                  if (buy <= now && buy <= expires && (!purchaseAt || buy < purchaseAt)) {
                    purchaseAt = buy;
                    viaCode = code;
                  }
                }
              } else
                sendSms(
                  'call_link',
                  smsAt,
                  (l) =>
                    `${m.name}: Here is your secure link to complete your order: ${l} Reply STOP to opt out.`,
                );
            }
            if (chance(r, 0.25)) {
              const buy = new Date(callAt.getTime() + between(r, 10 * MIN, 12 * HOUR));
              if (buy <= now && buy <= expires && (!purchaseAt || buy < purchaseAt))
                purchaseAt = buy;
            }
          }
          rows.tasks.push({
            id: taskId,
            tenant_id: m.tenantId,
            journey_id: journeyId,
            target: 'ai',
            reason: 'default',
            to_e164: c.phone,
            status: 'done',
            not_before: due,
            not_after: notAfter,
            assigned_user_id: null,
            claimed_at: null,
            outcome: answered ? callOutcome : status,
            notes: null,
            attempts: 1,
            completed_at: new Date(callAt.getTime() + 2 * MIN),
            created_at: due,
            updated_at: due,
          });
          rows.calls.push({
            id: callId,
            tenant_id: m.tenantId,
            call_task_id: taskId,
            journey_id: journeyId,
            mode: 'ai',
            provider: 'simulated',
            provider_call_sid: `SIMCA${token(r, 24)}`,
            to_e164: c.phone,
            status,
            answered_by: answered ? 'human' : outcomeKind === 'voicemail' ? 'machine' : null,
            outcome: callOutcome,
            turns: answered ? 1 : 0,
            answered_at: answeredAt,
            ended_at: new Date(callAt.getTime() + (answered ? 90_000 : 30_000)),
            created_at: callAt,
            updated_at: callAt,
          });
          ev(
            answered
              ? 'call_outcome'
              : status === 'voicemail'
                ? 'call_voicemail_hangup'
                : 'call_ended',
            callAt,
            { outcome: callOutcome ?? status },
          );
          continue;
        }
        if (!canSms(due)) {
          ev('step_skipped', due, { step, reason: c.phone ? 'no_sms_consent' : 'no_phone' });
          continue;
        }
        if (step === 'sms1') {
          const stop = sendSms('sms1', due, (l) => SMS_TEXT(m.name, l));
          if (stop) {
            optedOutAt = stop;
            ended = true;
            break;
          }
        } else {
          const code =
            (rows.codes.find((x) => x.journey_id === journeyId)?.code as string | undefined) ??
            `BACK10-${token(r, 6, CODE)}`;
          if (!rows.codes.some((x) => x.journey_id === journeyId)) {
            rows.codes.push({
              id: randomUUID(),
              tenant_id: m.tenantId,
              journey_id: journeyId,
              code,
              percent: 10,
              provider: 'local',
              provider_ref: null,
              status: 'issued',
              expires_at: expires,
              redeemed_order_id: null,
              created_at: due,
            });
            ev('discount_issued', due, { percent: 10, code, provider: 'local' });
          }
          sendSms('sms2', due, (l) => SMS2_TEXT(m.name, 10, code, expires, l));
          if (chance(r, 0.12)) {
            const buy = new Date(due.getTime() + between(r, 5 * MIN, 30 * HOUR));
            if (buy <= now && buy <= expires && (!purchaseAt || buy < purchaseAt)) {
              purchaseAt = buy;
              viaCode = code;
            }
          }
        }
        if (purchaseAt && purchaseAt <= due) break;
      }

      if (optedOutAt) {
        Object.assign(journey, {
          status: 'opted_out',
          next_step: null,
          next_step_at: null,
          ended_at: optedOutAt,
        });
        ev('opted_out', optedOutAt, { via: 'keyword' });
        purchaseAt = null;
      } else if (purchaseAt) {
        Object.assign(journey, {
          status: 'recovered',
          next_step: null,
          next_step_at: null,
          ended_at: purchaseAt,
        });
        ev('recovered', purchaseAt, {});
      } else if (pendingNext) {
        Object.assign(journey, {
          status: 'active',
          next_step: pendingNext.step,
          next_step_at: pendingNext.at,
        });
      } else if (expires <= now) {
        Object.assign(journey, {
          status: 'expired',
          next_step: null,
          next_step_at: null,
          ended_at: expires,
        });
        ev('expired', expires);
        for (const code of rows.codes.filter((x) => x.journey_id === journeyId))
          code.status = 'expired';
      } else
        Object.assign(journey, { status: 'active', next_step: 'expire', next_step_at: expires });
      void ended;
    }
    rows.journeys.push(journey);
    // Same as the live engine's stopContact(): an ended journey leaves nothing waiting.
    if (!['scheduled', 'active', 'holdout'].includes(String(journey.status))) {
      for (const t of rows.tasks) {
        if (t.journey_id === journeyId && t.status === 'pending') {
          Object.assign(t, {
            status: 'cancelled',
            outcome: 'journey_ended',
            completed_at: journey.ended_at ?? now,
          });
        }
      }
    }

    // The order (if any) and its credit.
    if (purchaseAt && (journey.status === 'recovered' || journey.status === 'cancelled')) {
      const orderId = randomUUID();
      const discounted = viaCode ? Math.round(p.totalMinor * 0.9) : p.totalMinor;
      rows.orders.push({
        id: orderId,
        tenant_id: m.tenantId,
        source: m.platform,
        external_id: `${m.platform === 'shopify' ? '' : 'ord_'}${500000 + ci}`,
        checkout_external_id: extId,
        customer_id: c.id,
        email: c.email,
        phone_e164: c.phone,
        currency: m.currency,
        total_minor: discounted,
        financial_status: 'paid',
        discount_codes: viaCode ? [viaCode] : [],
        source_created_at: purchaseAt,
        source_updated_at: purchaseAt,
        created_at: purchaseAt,
        updated_at: purchaseAt,
      });
      Object.assign(checkoutRow, { status: 'completed', completed_at: purchaseAt });
      journey.recovered_order_id = orderId;
      if (viaCode) {
        codesUsed.add(viaCode);
        const code = rows.codes.find((x) => x.code === viaCode);
        if (code) Object.assign(code, { status: 'redeemed', redeemed_order_id: orderId });
      }
      if (journey.status === 'recovered' && !isHoldout) {
        const reasons: string[] = [];
        if (evidence.click && evidence.click <= purchaseAt) reasons.push('link_click');
        if (viaCode) reasons.push('discount_code');
        if (evidence.call && evidence.call <= purchaseAt) reasons.push('answered_call');
        const creditId = randomUUID();
        const evalAt = new Date(purchaseAt.getTime() + MIN);
        if (!reasons.length || evalAt > now) {
          rows.credits.push({
            id: creditId,
            tenant_id: m.tenantId,
            order_id: orderId,
            journey_id: journeyId,
            status: evalAt > now ? 'pending' : 'not_credited',
            reasons: [],
            evaluated_at: evalAt > now ? null : evalAt,
            created_at: purchaseAt,
          });
        } else {
          const rates = fxOn(purchaseAt);
          const conv = convertMinor(discounted, m.currency, 'USD', { ...rates, EUR: 1 });
          const fee = feeFor(conv.amountMinor, m.feeBps);
          const entryId = randomUUID();
          const fx =
            m.currency === 'USD'
              ? {
                  source: 'identity',
                  from: 'USD',
                  to: 'USD',
                  rate: 1,
                  order_amount_minor: discounted,
                  converted_minor: discounted,
                }
              : {
                  source: 'seed',
                  from: m.currency,
                  to: 'USD',
                  rate: conv.rate,
                  rate_date: dayOf(purchaseAt),
                  order_amount_minor: discounted,
                  converted_minor: conv.amountMinor,
                };
          if (fee > 0)
            rows.entries.push({
              id: entryId,
              kind: 'fee',
              key: `fee:${orderId}`,
              description: `${m.feeBps / 100}% of order ${500000 + ci} (${reasons.join(', ')})`,
              orderId,
              fx,
              walletDelta: -fee,
              counter: 'platform_revenue',
              at: evalAt,
            });
          rows.credits.push({
            id: creditId,
            tenant_id: m.tenantId,
            order_id: orderId,
            journey_id: journeyId,
            status: 'credited',
            reasons,
            fee_bps: m.feeBps,
            order_amount_minor: discounted,
            order_currency: m.currency,
            order_amount_billing_minor: conv.amountMinor,
            fee_minor: fee,
            fee_currency: 'USD',
            reversed_fee_minor: 0,
            fee_entry_id: fee > 0 ? entryId : null,
            shopify_tagged_at: m.platform === 'shopify' ? evalAt : null,
            evaluated_at: evalAt,
            created_at: purchaseAt,
          });
          ev('credit_evaluated', evalAt, {
            status: 'credited',
            reasons,
            fee_minor: fee,
            currency: 'USD',
          });
          credited.push({
            orderId,
            at: purchaseAt,
            feeMinor: fee,
            orderMinor: discounted,
            creditId,
            currency: m.currency,
          });
        }
      }
    }
  }

  // Refunds: ~5% of credited orders, within 30 days, half of them partial.
  for (const cr of credited) {
    if (!chance(r, 0.05) || cr.feeMinor === 0) continue;
    const at = new Date(cr.at.getTime() + between(r, DAY, 25 * DAY));
    if (at > now) continue;
    const amount = chance(r, 0.5)
      ? cr.orderMinor
      : Math.round(cr.orderMinor * between(r, 0.2, 0.6));
    const rev = proportionalReversal({
      feeMinor: cr.feeMinor,
      orderMinor: cr.orderMinor,
      refundMinor: amount,
      alreadyReversed: 0,
    });
    if (rev <= 0) continue;
    const entryId = randomUUID();
    const extRefund = `re_${token(r, 10)}`;
    rows.entries.push({
      id: entryId,
      kind: 'fee_reversal',
      key: `refund:${m.platform}:${extRefund}`,
      description: `Fee reversal for refund ${extRefund}`,
      orderId: cr.orderId,
      fx: { refund_amount_minor: amount, refund_currency: cr.currency },
      walletDelta: rev,
      counter: 'platform_revenue',
      at,
    });
    rows.refunds.push({
      tenant_id: m.tenantId,
      order_id: cr.orderId,
      source: m.platform,
      external_id: extRefund,
      amount_minor: amount,
      currency: cr.currency,
      refunded_at: at,
      reversal_entry_id: entryId,
      reversed_fee_minor: rev,
      outcome: 'reversed',
      created_at: at,
    });
    const credit = rows.credits.find((x) => x.id === cr.creditId)!;
    credit.reversed_fee_minor = rev;
  }

  // Wallet: initial top-up, then auto top-ups so new contact was never paused.
  const timeline = rows.entries.slice().sort((a, b) => a.at.getTime() - b.at.getTime());
  const topupAt = (at: Date, amountMajor: number) => {
    const id = randomUUID();
    const entryId = randomUUID();
    rows.topups.push({
      id,
      tenant_id: m.tenantId,
      provider: m.platform === 'shopify' ? 'shopify' : 'simulated',
      amount_minor: amountMajor * 100,
      currency: 'USD',
      status: 'active',
      provider_ref:
        m.platform === 'shopify' ? `gid://shopify/AppPurchaseOneTime/seed-${token(r, 10)}` : null,
      test: m.platform === 'shopify',
      entry_id: entryId,
      created_by: m.ownerId,
      created_at: at,
      confirmed_at: at,
    });
    rows.entries.push({
      id: entryId,
      kind: 'topup',
      key: `topup:${id}`,
      description: `${m.platform === 'shopify' ? 'Shopify bill' : 'Simulated'} top-up ${amountMajor} USD`,
      orderId: null,
      fx: null,
      walletDelta: amountMajor * 100,
      counter: 'topup_clearing',
      at,
    });
    return amountMajor * 100;
  };
  let balance = topupAt(new Date(start.getTime() - DAY), 500);
  const lowBalanceStore = m.index === 3; // shows the "running low" state on the operator view
  for (const e of timeline) {
    if (e.walletDelta < 0 && balance + e.walletDelta < (lowBalanceStore ? 500 : 10000)) {
      balance += topupAt(
        new Date(e.at.getTime() - 5 * MIN),
        lowBalanceStore ? 50 : pick(r, [250, 500]),
      );
    }
    balance += e.walletDelta;
  }

  // A few failed webhook deliveries for the "Replay" action. Realistic cause: the store's API
  // timed out while we fetched details, so all 5 attempts failed. The payload is a stale update of
  // a checkout we already have, so a replay succeeds and changes nothing (versioned upserts,
  // ADR-0016). No customer data in these payloads.
  const stale = rows.checkouts.filter((c) => c.tenant_id === m.tenantId).slice(0, 3);
  stale.forEach((c, i) => {
    const at = new Date(now.getTime() - between(r, HOUR, 10 * DAY));
    const older = new Date((c.source_updated_at as Date).getTime() - HOUR).toISOString();
    const payload =
      m.platform === 'shopify'
        ? {
            id: c.external_id,
            currency: c.currency,
            total_price: (Number(c.total_minor) / 100).toFixed(2),
            line_items: [],
            created_at: older,
            updated_at: older,
          }
        : {
            id: `seed-replay-${m.index}-${i}`,
            type: 'abandoned_checkout',
            occurred_at: older,
            data: {
              checkout_id: c.external_id,
              customer: {},
              currency: c.currency,
              amount_minor: Number(c.total_minor),
              items: [],
            },
          };
    rows.webhookEvents.push({
      tenant_id: m.tenantId,
      source: m.platform,
      topic: m.platform === 'shopify' ? 'checkouts/update' : 'abandoned_checkout',
      external_id: `seed-failed-${m.index}-${i}`,
      occurred_at: at,
      payload: JSON.stringify(payload),
      status: 'failed',
      attempts: 5,
      last_error: 'store API timed out (HTTP 503) on all 5 attempts; safe to replay',
      received_at: at,
    });
  });
  return rows;
}

/* -------------------------------- writing -------------------------------- */

async function insertChunks(tx: Tx, table: string, rows: Record<string, unknown>[], size = 400) {
  for (let i = 0; i < rows.length; i += size) {
    await tx
      .insertInto(table as never)
      .values(rows.slice(i, i + size) as never)
      .execute();
  }
}

async function writeMerchant(db: Db, m: MerchantSpec, o: SeedOptions, rows: Rows) {
  await withContext(db, { tenantId: m.tenantId, userId: m.ownerId }, async (tx) => {
    await tx
      .insertInto('tenant_settings')
      .values({
        tenant_id: m.tenantId,
        simulated_mode: true,
        fee_bps: m.feeBps,
        human_threshold_minor: m.closerThresholdMinor,
        holdout_percent: 10,
        billing_currency: 'USD',
      })
      .execute();
    if (m.platform === 'shopify') {
      await tx
        .insertInto('consent_attestations')
        .values({
          tenant_id: m.tenantId,
          kind: 'voice_calls_incl_ai',
          action: 'attested',
          statement_version: 'v1',
          statement: 'Seeded attestation',
          actor_user_id: m.ownerId,
          created_at: new Date(o.now.getTime() - 120 * DAY),
        })
        .execute();
      // A shop we cannot call (no token): seeded history only, no live Shopify traffic.
      await tx
        .insertInto('shopify_shops')
        .values({
          tenant_id: m.tenantId,
          shop_domain: `${m.slug}.myshopify.com`,
          access_token_enc: null,
          scopes: 'read_orders,write_orders,read_customers,write_discounts',
          webhooks_registered: true,
          webhook_topics: JSON.stringify(
            Object.fromEntries(
              WEBHOOK_TOPICS.map((t) => [
                t,
                { ok: true, error: null, at: new Date(o.now.getTime() - 120 * DAY).toISOString() },
              ]),
            ),
          ),
          installed_at: new Date(o.now.getTime() - 120 * DAY),
        })
        .execute();
    }
    const accounts = {
      merchant_wallet: randomUUID(),
      platform_revenue: randomUUID(),
      topup_clearing: randomUUID(),
    };
    await tx
      .insertInto('ledger_accounts')
      .values(
        Object.entries(accounts).map(([kind, id]) => ({
          id,
          tenant_id: m.tenantId,
          kind: kind as never,
          currency: 'USD',
        })),
      )
      .execute();

    await insertChunks(tx, 'customers', rows.customers);
    await insertChunks(tx, 'consent_events', rows.consent);
    await insertChunks(tx, 'checkouts', rows.checkouts);
    await insertChunks(tx, 'orders', rows.orders);
    await insertChunks(tx, 'recovery_journeys', rows.journeys);
    await insertChunks(tx, 'journey_events', rows.events);
    await insertChunks(tx, 'tracked_links', rows.links);
    await insertChunks(tx, 'link_clicks', rows.clicks);
    await insertChunks(tx, 'outbound_messages', rows.outbound);
    await insertChunks(tx, 'inbound_messages', rows.inbound);
    await insertChunks(tx, 'discount_codes', rows.codes);
    await insertChunks(tx, 'call_tasks', rows.tasks);
    await insertChunks(tx, 'calls', rows.calls);
    await insertChunks(tx, 'call_turns', rows.turns);
    await insertChunks(tx, 'webhook_events', rows.webhookEvents);

    // ledger: entries first, then postings (wallet posting first; triggers keep balances)
    const entries = rows.entries.slice().sort((a, b) => a.at.getTime() - b.at.getTime());
    await insertChunks(
      tx,
      'journal_entries',
      entries.map((e) => ({
        id: e.id,
        tenant_id: m.tenantId,
        kind: e.kind,
        idempotency_key: e.key,
        description: e.description,
        order_id: e.orderId,
        fx: e.fx ? JSON.stringify(e.fx) : null,
        created_at: e.at,
      })),
    );
    await insertChunks(
      tx,
      'journal_postings',
      entries.flatMap((e) => [
        {
          entry_id: e.id,
          tenant_id: m.tenantId,
          account_id: accounts.merchant_wallet,
          amount_minor: e.walletDelta,
          currency: 'USD',
        },
        {
          entry_id: e.id,
          tenant_id: m.tenantId,
          account_id: accounts[e.counter as keyof typeof accounts],
          amount_minor: -e.walletDelta,
          currency: 'USD',
        },
      ]),
    );
    await insertChunks(tx, 'topups', rows.topups);
    await insertChunks(tx, 'credits', rows.credits);
    await insertChunks(tx, 'refunds', rows.refunds);
  });
}

async function ensureIdentity(db: Db, m: MerchantSpec, o: SeedOptions) {
  await withContext(db, { tenantId: m.tenantId, userId: m.ownerId }, async (tx) => {
    await tx
      .insertInto('tenants')
      .values({
        id: m.tenantId,
        name: m.name,
        slug: `${m.slug}-seed`,
        timezone: m.country === 'US' ? 'America/New_York' : 'UTC',
        is_demo: true,
        seed_meta: JSON.stringify({
          seed: o.seed,
          merchants: o.merchants,
          checkouts: o.checkouts,
          index: m.index,
        }),
      } as never)
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
    const email = m.demoLogin ? DEMO_MERCHANT_EMAIL : `owner.${m.slug}@example.com`;
    await tx
      .insertInto('users')
      .values({
        id: m.ownerId,
        tenant_id: m.tenantId,
        email,
        password_hash: await argon2.hash(randomUUID(), { type: argon2.argon2id }),
        role: 'owner',
        is_demo: m.demoLogin,
      } as never)
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  });
}

async function seedFxHistory(db: Db, o: SeedOptions) {
  const values: Record<string, unknown>[] = [];
  for (let d = 0; d <= 62; d++) {
    const day = dayOf(new Date(o.now.getTime() - d * DAY));
    for (const [currency, per_eur] of Object.entries(fxForDay(o.seed, day)))
      values.push({ currency, rate_date: day, per_eur, source: 'seed' });
  }
  await db.transaction().execute(async (tx) => {
    for (let i = 0; i < values.length; i += 200) {
      await tx
        .insertInto('fx_rates')
        .values(values.slice(i, i + 200) as never)
        .onConflict((oc) => oc.columns(['currency', 'rate_date']).doNothing())
        .execute();
    }
  });
}

/** Credited order value per 7-day window back from `now` (0 = this week). */
export function weeklyRecovered(rows: Rows, now: Date, week: number): number {
  const lo = now.getTime() - (week + 1) * 7 * DAY;
  const hi = now.getTime() - week * 7 * DAY;
  return rows.credits
    .filter((c) => c.status === 'credited' && c.evaluated_at)
    .filter((c) => {
      const t = new Date(c.evaluated_at as Date | string).getTime();
      return t >= lo && t < hi;
    })
    .reduce((s, c) => s + Number(c.order_amount_billing_minor ?? 0), 0);
}

/**
 * The one-click demo store tells a growth story: its headline ("recovered this
 * week") must be up on last week, and its closer queue must not be empty. The ramp makes that likely; order values are
 * noisy, so we try up to 20 deterministic variants of the same store and keep the
 * first that is up. Every variant is a full, verifier-checked simulation.
 */
export function simulateDemoMerchant(m: MerchantSpec, o: SeedOptions, linkBase: string): Rows {
  // A good demo variant: this week is up on last week, and the closer queue is not empty.
  const good = (rows: Rows) =>
    weeklyRecovered(rows, o.now, 0) > weeklyRecovered(rows, o.now, 1) &&
    rows.tasks.filter((t) => t.target === 'human' && t.status === 'pending').length >= 2;
  let rows = simulateMerchant(m, o, linkBase);
  for (let v = 1; v <= 20 && !good(rows); v++) rows = simulateMerchant(m, o, linkBase, v);
  return rows;
}

export { linkBaseFrom } from '../lib/links.js';

/** Seeds (or re-seeds) one merchant. Identity rows must exist; business data must be empty. */
export async function seedMerchant(db: Db, m: MerchantSpec, o: SeedOptions, linkBase: string) {
  await ensureIdentity(db, m, o);
  await writeMerchant(
    db,
    m,
    o,
    m.demoLogin ? simulateDemoMerchant(m, o, linkBase) : simulateMerchant(m, o, linkBase),
  );
}

export async function seedPlatform(db: Db, o: SeedOptions, linkBase: string): Promise<SeedResult> {
  const specs = merchantSpecs(o);
  await seedFxHistory(db, o);
  for (const m of specs) await seedMerchant(db, m, o, linkBase);
  const operatorId = uuidFrom(o.seed, 'operator');
  await withContext(db, { tenantId: null, userId: operatorId }, (tx) =>
    tx
      .insertInto('users')
      .values({
        id: operatorId,
        tenant_id: null,
        email: DEMO_OPERATOR_EMAIL,
        password_hash: 'x',
        role: 'platform_admin',
        is_demo: true,
      } as never)
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
  return {
    demoTenantId: specs[0]!.tenantId,
    operatorUserId: operatorId,
    merchants: specs.map((m) => ({ tenantId: m.tenantId, name: m.name, country: m.country })),
  };
}

/* ------------------------------ verification ----------------------------- */

export interface SeedVerification {
  failures: string[];
  stats: { journeys: number; holdoutShare: number; treatedRate: number; holdoutRate: number };
}

/**
 * Re-checks every business invariant on stored data (as the app role, per tenant):
 * balanced ledger + cache == sum, holdout never contacted, every SMS/call inside
 * 09-21 local with consent at that moment, every credit backed by evidence before
 * the order and inside 72 h.
 */
export async function verifySeed(
  db: Db,
  tenantIds: string[],
  now: Date,
  pepper: string,
): Promise<SeedVerification> {
  const failures: string[] = [];
  let journeys = 0;
  let holdout = 0;
  const conv = { t: 0, tn: 0, h: 0, hn: 0 };
  for (const tenantId of tenantIds) {
    await withContext(db, { tenantId, userId: null }, async (tx) => {
      const f = (msg: string) => failures.push(`${tenantId.slice(0, 8)}: ${msg}`);
      const bad = await sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM (SELECT entry_id FROM journal_postings GROUP BY entry_id HAVING sum(amount_minor) <> 0 OR count(*) < 2) x`.execute(
        tx,
      );
      if (bad.rows[0]!.n) f(`${bad.rows[0]!.n} unbalanced entries`);
      const drift = await sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM ledger_accounts a WHERE a.balance_minor <> COALESCE((SELECT sum(p.amount_minor) FROM journal_postings p WHERE p.account_id = a.id), 0)`.execute(
        tx,
      );
      if (drift.rows[0]!.n) f('balance cache drift');

      const hc = await sql<{ n: number }>`
        SELECT (SELECT count(*) FROM outbound_messages m JOIN recovery_journeys j ON j.id = m.journey_id WHERE j.is_holdout)
             + (SELECT count(*) FROM calls c JOIN recovery_journeys j ON j.id = c.journey_id WHERE j.is_holdout)
             + (SELECT count(*) FROM credits c JOIN recovery_journeys j ON j.id = c.journey_id WHERE j.is_holdout) AS n`.execute(
        tx,
      );
      if (Number(hc.rows[0]!.n)) f('holdout journey was contacted or billed');

      const js = await tx
        .selectFrom('recovery_journeys')
        .select(['is_holdout', 'status', 'expires_at'])
        .execute();
      journeys += js.length;
      for (const j of js) {
        if (j.is_holdout) holdout++;
        if (new Date(j.expires_at) > now) continue;
        const converted = j.status === 'recovered' || j.status === 'cancelled';
        if (j.is_holdout) {
          conv.hn++;
          if (converted) conv.h++;
        } else {
          conv.tn++;
          if (converted) conv.t++;
        }
      }

      const contacts = await sql<{
        kind: string;
        at: Date;
        phone: string;
        country_code: string | null;
        province_code: string | null;
      }>`
        SELECT 'sms' AS kind, m.created_at AS at, m.to_e164 AS phone, c.country_code, c.province_code
          FROM outbound_messages m JOIN recovery_journeys j ON j.id = m.journey_id JOIN checkouts c ON c.id = j.checkout_id
        UNION ALL
        SELECT 'voice', k.created_at, k.to_e164, c.country_code, c.province_code
          FROM calls k JOIN recovery_journeys j ON j.id = k.journey_id JOIN checkouts c ON c.id = j.checkout_id`.execute(
        tx,
      );
      const consent = await tx
        .selectFrom('consent_events')
        .select(['phone_e164', 'channel', 'action', 'source', 'occurred_at'])
        .orderBy('occurred_at')
        .execute();
      const att = await tx
        .selectFrom('consent_attestations')
        .select(['action', 'created_at'])
        .orderBy('created_at')
        .execute();
      const sup = await tx.selectFrom('suppression_list').select(['phone_hash']).execute();
      const supSet = new Set(sup.map((s) => s.phone_hash.toString('hex')));
      const latest = (phone: string, channel: 'sms' | 'voice', at: Date) =>
        consent
          .filter(
            (e) => e.phone_e164 === phone && e.channel === channel && new Date(e.occurred_at) <= at,
          )
          .at(-1);
      let quiet = 0;
      let noConsent = 0;
      for (const c of contacts.rows) {
        const at = new Date(c.at);
        if (
          !isAllowedAt(
            at,
            candidateZones({
              phoneE164: c.phone,
              countryCode: c.country_code,
              province: c.province_code,
            }),
          )
        )
          quiet++;
        if (supSet.has(phoneHash(pepper, c.phone).toString('hex'))) noConsent++;
        const sms = latest(c.phone, 'sms', at);
        if (c.kind === 'sms') {
          if (sms?.action !== 'granted') noConsent++;
        } else {
          const v = latest(c.phone, 'voice', at);
          const a = att.filter((x) => new Date(x.created_at) <= at).at(-1);
          const implied =
            a?.action === 'attested' &&
            sms?.action === 'granted' &&
            sms.source === 'shopify_sms_marketing' &&
            new Date(sms.occurred_at) >= new Date(a.created_at);
          const explicitOk = v?.action === 'granted';
          const vAt = v ? new Date(v.occurred_at).getTime() : -1;
          const sAt = sms ? new Date(sms.occurred_at).getTime() : -1;
          const ok = v && vAt >= sAt ? explicitOk : implied || explicitOk;
          if (!ok) noConsent++;
        }
      }
      if (quiet) f(`${quiet} contacts outside 09:00-21:00 local`);
      if (noConsent) f(`${noConsent} contacts without consent at that moment`);

      const noEvidence = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM credits c
        JOIN orders o ON o.id = c.order_id JOIN recovery_journeys j ON j.id = c.journey_id
        WHERE c.status = 'credited' AND (
          COALESCE(o.source_created_at, o.created_at) > j.expires_at OR NOT (
            EXISTS (SELECT 1 FROM link_clicks l WHERE l.journey_id = j.id AND NOT l.is_bot AND l.clicked_at <= COALESCE(o.source_created_at, o.created_at))
            OR EXISTS (SELECT 1 FROM discount_codes d WHERE d.journey_id = j.id AND d.redeemed_order_id = o.id)
            OR EXISTS (SELECT 1 FROM calls k WHERE k.journey_id = j.id AND k.answered_by = 'human' AND k.answered_at <= COALESCE(o.source_created_at, o.created_at))
            OR EXISTS (SELECT 1 FROM call_tasks t WHERE t.journey_id = j.id AND t.target = 'human' AND t.outcome IN ('reached_will_buy', 'reached_not_interested') AND t.completed_at <= COALESCE(o.source_created_at, o.created_at))))`.execute(
        tx,
      );
      if (noEvidence.rows[0]!.n) f(`${noEvidence.rows[0]!.n} credits without evidence`);
      // the live engine cancels pending calls when a journey ends; nothing may wait on a closed journey
      const orphan = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM call_tasks t JOIN recovery_journeys j ON j.id = t.journey_id
        WHERE t.status IN ('pending', 'in_progress') AND j.status NOT IN ('scheduled', 'active', 'holdout')`.execute(
        tx,
      );
      if (orphan.rows[0]!.n) f(`${orphan.rows[0]!.n} pending call tasks on ended journeys`);
      // nothing is overdue at seed time: every live journey's next step is now or later
      const overdue = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM recovery_journeys
        WHERE status IN ('scheduled', 'active', 'holdout') AND next_step_at < ${new Date(now.getTime() - 60_000)}`.execute(
        tx,
      );
      if (overdue.rows[0]!.n) f(`${overdue.rows[0]!.n} live journeys with a next step in the past`);
    });
  }
  return {
    failures,
    stats: {
      journeys,
      holdoutShare: journeys ? holdout / journeys : 0,
      treatedRate: conv.tn ? conv.t / conv.tn : 0,
      holdoutRate: conv.hn ? conv.h / conv.hn : 0,
    },
  };
}
