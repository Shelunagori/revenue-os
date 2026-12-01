# UI design notes (Phase 6)

Brief: deep green for trust and growth, warm amber for actions, lots of white space, **one big headline number per page**, clean on mobile, each screen understood in ~5 seconds.

| token       | hex                   | use                                                |
| ----------- | --------------------- | -------------------------------------------------- |
| pine        | `#0E3B2E`             | brand, headline numbers, titles                    |
| moss        | `#2F7A55`             | growth, charts, positive states                    |
| amber       | `#E39A2D`             | things you can press (primary buttons, focus ring) |
| amber-ink   | `#9A5B0B`             | amber text on white (contrast)                     |
| ink / sage  | `#16211C` / `#5E6E66` | body / secondary text                              |
| mist / line | `#F2F6F3` / `#DFE7E2` | quiet fills / dividers                             |

- **Type:** Bricolage Grotesque for numbers and titles (the headline number carries each page). Public Sans for text: plain and trustworthy, a US federal typeface, fitting US merchants.
- **Layout:** each screen opens with a sentence-case label and one number ("Recovered this week $3,094"), then one chart, then a plain table. Sections are separated by white space and a single rule, not card stacks. Left rail on desktop, scrollable top bar on mobile.
- **Landing hero:** the recovery journey itself (30 min text → 2 h call → 24 h code → 72 h measure), the most characteristic thing in this product. Numbered/timeline treatment because it really is a sequence.
- **Words:** shopper-facing plain language ("Ours / Not ours", "Clicked link", "Is it working?"), active verbs on buttons, no all-caps labels, no jargon (holdout is explained as "the 1 in 10 we left alone").
- Reviewed with headless-Chrome screenshots at 1280 px and 390 px during the build. That review changed: the funnel label (recovered orders also come from codes and calls), the Billing page (a 200-row raw list became 15 recent orders with plain labels and "Show all"), the demo state of Connect Shopify, and a replay action for failed events.
