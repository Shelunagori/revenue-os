# ADR-0030: Deterministic demo seed, verified by invariants

- Status: Accepted (Phase 6)

## Decision

`pnpm db:seed` builds a realistic, **US-focused** platform:

- 25 merchants: 20 US (Miami-heavy, USD, US time zones) and 5 UK/FR/CA. Shopify/generic mix 70/30.
- ~20k checkouts over the **last 60 days relative to now**. Journeys still inside their 72 h window are left **in flight**, so the live ticker continues them.
- Repeat customers, consent mixes, holdout, tracked links with human and bot clicks, AI calls (no answer / voicemail / conversations with transcripts younger than 30 days), human closer tasks, STOP replies, discount codes, orders, credits with all three reasons, refunds, Shopify-bill and simulated top-ups, and a few failed webhooks for the replay action.

**How:** every journey is simulated **in memory with the same pure functions the live engine uses** (holdout hash, quiet hours incl. DST, consent rules incl. the attestation, one active journey per phone, fee/FX math, credit rules). The rows are then bulk-inserted through the **app role**, so RLS applies even to seeding. Ledger postings go through the real triggers.

**Why not drive the real engine for every event:** ~20k journeys × several steps × ~15 queries each over the network to Neon would take hours. The in-memory simulation takes ~10 s locally and under a minute against Neon. To keep the "same rules" guarantee honest, `verifySeed()` re-checks every invariant on the **stored** data and the seed fails if any is broken:

1. every journal entry is balanced, and each account's cached balance equals the sum of its postings;
2. holdout journeys are never contacted or billed;
3. every SMS and call happened 09:00–21:00 in the customer's zone(s);
4. every SMS and call had consent **at that moment** (explicit, or attestation-implied voice, minus suppression);
5. every credited order has evidence before the order (human click, our code, answered call or a reached human closer) inside 72 h.
   The verifier caught two real generator bugs during development (a call stamped one minute past 21:00; a call after an earlier "stop calling me"). Both are fixed and covered by the test.

**Safety:** phones come from officially fictional ranges (US/CA 555-01XX, UK Ofcom drama landlines, FR ARCEP fiction ranges) and are validated with libphonenumber; emails use `example.com`. Seeded Shopify shops have **no token**, so seeded data never triggers Shopify API calls (tagging and discount creation skip shops without a token). FX history rows are marked `source = 'seed'` and never override real ECB rows.

**Determinism:** ids of tenants and owners, merchant specs and every random choice derive from `seed`. "Reset demo" regenerates the demo store from the parameters stored on the tenant (`seed_meta`) with dates relative to the moment of reset. Counts are identical (tested).
