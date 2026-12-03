# UI design system

A B2B SaaS look in the style of Stripe, Mercury and Linear: quiet surfaces, one accent colour, dense but readable tables, light and dark themes. The mockups are in `docs/design/mockups/` (A = light, B = dark), and screenshots of every page are in `docs/screenshots/`.

## Tokens

All colours are CSS variables in `apps/web/app/globals.css`. Light values sit on `:root` and dark values on `[data-theme='dark']`. Tailwind v4 maps them through `@theme inline` (`bg-surface`, `text-fg-2`, `border-border`, …). **Never write a hex value in a component.** Recharts needs literal colours, so `useTokens()` reads the computed variables and re-reads them when the theme changes.

| token                                | light                                         | dark                                          | use                                                 |
| ------------------------------------ | --------------------------------------------- | --------------------------------------------- | --------------------------------------------------- |
| bg / surface / subtle / muted        | `#f6f7f9` / `#ffffff` / `#fafbfc` / `#eef1f4` | `#0b0d0f` / `#14171b` / `#171b20` / `#1d2227` | page / cards / sidebar, table heads / hover, tracks |
| border / input-border                | `#e3e7ec` / `#d9dee4`                         | `#262b31` / `#30363d`                         | dividers / form fields                              |
| text / text-2 / text-3               | `#0f1b2d` / `#4a5568` / `#5f6b7a`             | `#e8ebee` / `#a7b0ba` / `#8b95a1`             | body / secondary / hints (all AA on surface)        |
| primary                              | `#0f1b2d` on white                            | `#34d399` on `#06281d`                        | the one primary button per view                     |
| accent (+text, soft)                 | `#0e9f6e`                                     | `#34d399`                                     | growth, positive states, selected nav, focus ring   |
| warn / info / danger (+soft)         | amber / blue / red                            | lighter tints                                 | status chips and banners only                       |
| chart-bar / chart-muted / chart-line | `#9fd9c5` / `#d6dce3` / `#0f1b2d`             | `#1f7a5c` / `#2a313a` / `#e8ebee`             | bars / maturing days, holdout / averages            |

- **Type:** Inter with tabular figures (`font-variant-numeric: tabular-nums`) everywhere numbers line up. Scale: xs 12, sm 13, base 14, md 15, lg 18, xl 28 (page title, KPI values).
- **Radius:** controls 8 px, cards 12 px. Cards have a 1 px border and, in light mode only, a near-invisible shadow.
- **Theme:** System / Light / Dark from the user menu, stored in `localStorage` as `ros-theme`. An inline head script sets `data-theme` before the first paint, so the theme never flashes (`lib/theme.ts`).

## Shell

- **Sidebar** (260 px; a Radix drawer below `lg`): logo, store switcher, the main nav with live counts (in progress, waiting for a closer), Integrations and Settings, and a user menu with the theme and Log out.
- **Top bar** (sticky): store name and page title, the Simulated badge, ⌘K search (a cmdk palette over pages, shoppers and orders), the date range (Today / 7 / 30 / 90 days, kept in the URL), page actions and Export.
- **State lives in the URL:** range, tab, filters, sort, cursor, page, page size and the open drawer. A changed filter resets the cursor, so a link always reproduces the view.
- Every data region has a loading skeleton, an empty state that says what will appear there, and an error state with Retry.

## Components (`components/kit/`)

Badge, Card, Stat, Tabs (with counts), Segmented, FilterChip (a dashed "+ Label" popover that shows the active value with a clear button), Menu, Drawer, Dialog, a DataTable on TanStack Table v8 (server sort with `aria-sort`, row selection, keyboard row open, a pager showing "1–10 of N" with Previous and Next), Sparkline, CiBar, Meter and JourneyDots.

## Rules

- **One primary action per view.** Everything else uses the secondary or ghost button.
- **Colour always comes with a word.** Chips read Recovered (green), In progress or Waiting (amber), Holdout or Ended (grey), Stopped (red), never colour alone.
- **Plain language:** "Asked for a person", "Clicked link", "Closes in 2 h". No raw codes, no all-caps.
- **Shopper times are in the shopper's zone** and marked "their time" (`lib/shopper-time.ts`). Lists show first names only, never a phone or email; a closer sees the full phone only after claiming the call.
- **Pagination is keyset** (sort value plus id), with a total count. Pages show 10 rows by default and offer 25 or 50. CSV export covers the rows on screen, and formula characters are defused.
- **Accessibility:** WCAG 2.1 AA in both themes. Playwright runs axe on every page in light and dark, on desktop and mobile. Focus rings use the accent colour, and table scroll regions are focusable and labelled.
- **Mobile:** no horizontal page scroll. Below 640 px, the main lists (Recovery, Closer queue, Operator merchants, Webhook events) become card lists (`DataTable mobileCard`); other tables scroll inside their card and hide secondary columns.
- **Logo:** the "come back" arrow mark from the mockups, mint on navy in light and dark on mint in dark (`--logo-bg`/`--logo-fg`), also the favicon.
- **Lift is always the last 30 days** and is labelled that way wherever it appears.

## Review log

Every page was compared with the mockups in both themes using `scripts/screenshots.mjs` (1440 px and 390 px). That review led to these changes: grid children got `min-width: 0` and table scrollers got `position: relative`, because an `sr-only` span was widening the page on phones. Mobile titles now wrap instead of truncating, and Export becomes an icon on phones. The top-up amounts sit on one row, the landing product shot switches with the theme, and the Next dev badge is hidden in screenshots.
