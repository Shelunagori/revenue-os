# ADR-0028: Incrementality measurement (holdout, intent-to-treat)

- Status: Accepted (Phase 5)

## Question it answers

"How many of these purchases would have happened anyway?" Billing uses **credited** orders (link click, code or answered call). The incrementality report checks honestly whether contacting customers causes _extra_ recoveries.

## Design

- **Randomization:** each journey gets `bucket = sha256(tenant, customer) mod 100`. `bucket < holdout_percent` (default 10%) puts it in the **holdout**, which is never contacted (ADR-0021). The assignment is deterministic per customer, so one customer doesn't flip between groups.
- **Unit and outcome (intent-to-treat):** every journey **created** in the date range is counted. _Converted_ = an order completed the checkout within the 72 h window, **including purchases before the first message** (status `cancelled`). Dropping those would bias the comparison: they happen equally in both groups, before any treatment.
- **Right-censoring:** journeys whose 72 h window hasn't closed yet are excluded (`excludedOpenWindows`).
- **Statistic:** treated rate p₁ = x₁/n₁, holdout rate p₂ = x₂/n₂, absolute lift d = p₁ − p₂, relative lift d/p₂.
- **95% CI:** for each rate, the **Wilson** score interval. For the difference, **Newcombe's hybrid score interval** (method 10). It behaves well with small and extreme proportions, unlike the Wald interval. Validated against Newcombe's published example (56/70 vs 48/80 → 0.0524..0.3339).
- **p-value:** two-sided pooled two-proportion z-test.
- **Significant** = enough data **and** the CI excludes 0.
- **Insufficient data** = < 30 journeys in either group, or < 10 conversions in total. With a 10% holdout that means ≥ 300 journeys. The UI says "not enough data yet" rather than showing a misleading number.
- **Revenue:** recovered order totals converted to the billing currency with the ECB rate of the order date. Incremental revenue = (revenue per treated journey − revenue per holdout journey) × treated journeys, compared with fees billed in the same cohort.

## Limitations (stated in the report UI and here)

- A CI on revenue needs bootstrap or a delta-method variance. Today revenue is a point estimate (pending).
- Cross-journey spillover: a customer with two carts in the same tenant stays in one group, which limits contamination.
- Small merchants won't reach significance for weeks. Pooling across merchants (platform-level) is a later, platform-admin-only report.
