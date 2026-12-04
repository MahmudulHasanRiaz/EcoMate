# Tenant Admin Redesign — Spec

Status: **implemented on staging, 2026-12-04** (sidebar + shell + gap log;
admin gates green). Muse review, staging redeploy and the live §8/§10
re-audit are still pending; the merge to `main` stays gated as before.
Inner-page gaps found during the round are logged in §9
(`docs/tenant-admin-gap-log.md`) and land in a follow-up round, P1 first.
Scope owner: tenant admin app only (`apps/admin`). The SaaS console
(`apps/platform-admin`) is the design reference — it is already designed the
way we want; do not redesign it in this round.

## 1. Why

The console already looks and behaves the way we want. The tenant admin does
not yet. This round restructures/redesigns the tenant admin UI so it feels
like the console, applying the same optimisation pattern already proven in
the new Sales Channels pages (`apps/admin/src/features/channels/`).

Priority order inside this round:

1. **Sidebar** — fully ours: attractive, premium, maximum UX.
2. **Overall look** — shell, header, page chrome, tokens, density.
3. **Page-by-page gaps** — note every UI gap / optimisation opportunity
   found per page in the gap log (§9). Fixing every inner page can come
   later; noting them now is mandatory, fixing the shell is not optional.

This redesign comes **before** the remaining roadmap work
(`docs/remaining-work-roadmap.md`), except that nothing here may break
staging, block the pending staging → main merge, or deploy production.

## 2. Reference pattern (Sales Channels)

Copy the optimisation pattern, not just the colours:

- One compact page per job; problems readable from the list itself
  (status, issues, last sync) without opening anything.
- Detail opens in one big centered modal (full-screen on mobile),
  summary left + tabs right, exactly **one** close (X) — including stacked
  dialogs.
- Lists that can grow to thousands: server pagination/search/filter/sort,
  page-size choice, checkboxes/bulk actions only when something is
  selected, failed rows highlighted with reason + retry, skeleton and
  empty states.
- Truthful states: never "Connected/Healthy/All clear" while issues exist;
  never error-as-zero; never raw status codes, UUIDs, JSON, or raw event
  codes in the UI; counts must agree across overview/list/detail.
- Smart UI: show nothing unnecessary, lose nothing necessary. No
  explanatory text-heavy screens, no heavy cards, compact heights,
  shorter buttons, less padding.

## 3. Design tokens (non-negotiable)

- Radius: **4px** cards/buttons/inputs, **2px** small tags/dots,
  **6px** modals/dialogs. Pills, switches, dots stay round.
  (`apps/admin/src/styles/admin-theme.css` already remaps the scale —
  keep it the single source; do not reintroduce large radii per component.)
- Colour: clean and vibrant, never dull/muted/hazy. Not flat fully
  white/black. Use the tenant's Settings branding colour as **one smart
  accent**: primary actions, active/selected/focus, key icons/links,
  subtle tints. Semantic status colours stay semantic.
  Accent must pass contrast in both themes — white-on-white selected
  states and invisible primary CTAs are release-blocking defects.
- Buttons by importance: solid white in list-page primary CTA spots,
  filled accent/indigo for form/dialog primary actions
  (Save/Create/Confirm).
- Logo/icon: theme-aware per `brand/` — light-appropriate mark in light
  mode, white mark / `#5B8CFF` on dark. Never the blue mark everywhere.
  Brand: primary `#1446CB`, bright `#0555FF`, navy `#031233`,
  deep `#020923`; tagline "The Operating System for Modern Commerce".
- No visible scrollbars as decoration, no decorative icons, no
  browser-native dialogs.
- Fully responsive: same UI perfect and premium on Android, iOS,
  desktop, web, at every width. Full-width on large screens, compact rows.
- One language per page. An English page is fully English — no mixed
  labels anywhere.
- Any dropdown likely to exceed ~5 items must be searchable/typable.
  Fixed lists of ≤5 may stay native selects.
- Never skip a feature because it is unconfigured. Build it with
  conditional logic: shown at runtime only when configured/enabled,
  hidden when not. Unconfigured ≠ missing from code.

## 4. Sidebar requirements

Current code: `apps/admin/src/components/layout/app-sidebar.tsx`,
`nav-group.tsx`, `nav-user.tsx`, `team-switcher.tsx`,
`data/sidebar-data.ts`, `data/sidebar-filter.ts`,
`apps/admin/src/components/ui/sidebar.tsx`.

Keep (behaviour contracts — do not break):

- Every existing route, URL, feature gate, and permission gate.
  Filtering by entitlements + permissions (`filterNavItems`) stays exact.
- Group structure: Dashboard; SELL (Orders, Support Enquiries, Dispatch,
  Scanner, Customers); MONEY (Payments, Refunds, Courier Settlement,
  Expenses, Accounting); CATALOG (Products); STOCK & PURCHASING
  (Inventory, Suppliers, Purchase Orders); CHANNELS (Sales Channels);
  GROWTH (Coupons & Discounts, Marketing, Marketing Attribution,
  Referrals, Landing Pages); TOOLS (POS Terminal, Tasks, Blocked,
  Media Gallery); Help Center; account footer. HR/monitoring groups
  (People/Payroll/Time/System; Insights, Access & Security, Content,
  System) keep their regrouping.
- **Landing Pages stays under GROWTH, outside Sales Channels.**
  Sales Channels = Overview / Website / Point of Sale / Messaging /
  Phone Call only.
- Expandable groups use **+/− only. No arrows/chevrons** for submenu
  expand anywhere in the sidebar.
- Pinned header (store switcher) and footer (account) with scrolling nav
  between; no scroll-fade masks that clip first/last items.
- Reserve a natural sidebar home for the decided future Unified Inbox
  Workplace (roadmap §7): Messenger, Instagram, WhatsApp, TikTok, and
  Website chat (no email in V1), full production-ready admin Workplace
  first, later Flutter Inbox on the same backend. Do not add a dead menu
  item for it in this redesign round.

Fix / achieve:

- Premium console-like finishing: spacing, type scale, active state,
  group labels, hover/focus, collapsed/icon mode, mobile drawer.
- No truncation/clipping: long labels (e.g. "Marketing Attribution"),
  store name, tenant name in account footer, top switcher, Scanner.
- Lower groups reachable without awkward scrolling; active item visible
  on load (scroll into view) instead of below the fold.
- Accordion behaviour must not surprise: opening one group must not hide
  the page the user is on.
- No transient wrong counts (0) while loading — skeleton or nothing.
- Keyboard navigable, visible focus ring, aria labels kept.

## 5. Shell / overall look

- Header, page title area, breadcrumbs (if any), content max-width,
  page padding, table density, filter bars, dialogs, toasts, empty
  states, skeletons — one consistent console-like system.
- Dashboard widgets: classified errors only (offline / IP blocked /
  session / permission / feature / upstream), never raw `403` or
  "Request failed with status code …". Previous good data stays visible
  under a banner with Retry; polling pauses offline; never retry
  401/403. Today KPIs show explicit `0`, not dashes, when the day is
  simply empty.
- Dates/times: one format everywhere (Dhaka day boundaries for "today").

## 6. Known audit defects this round must not reintroduce

Latest live audit (Features tenant, staging `719e59b5` build/deploy green)
and the rounds before it found, among others:

- White-on-white selected tabs/filters/options and invisible primary CTAs
  from brand-accent application.
- Count mismatches (overview vs list vs detail; issues badge vs open
  issues), stale "connection checked" times, HEALTHY beside open issues.
- Raw UUID rows, exact duplicate rows, raw JSON in Overrides, raw event
  codes (`push_stock`, `STOCK_VERIFY_FAILED`, …), duplicated activity
  events, "Unknown" actor instead of resolved name/System.
- Table clipping/overlap, domain truncation, modal footer clipping,
  stacked-dialog double X, leftover ">" indicators.
- Media Library broken tiles / UUID filenames.
- Landing editor: Add Section menu overlap, emoji icons.
- Sidebar clipping/truncation, groups below the fold, transient 0 counts.
- Storefront empty section heading rendered with zero products
  (fixed in `719e59b5` — keep empty sections hidden).
- Admin 502 root cause was a failed migration crash-looping the backend
  (fixed in `964ccd5a`) — UI work must never mask backend-down as
  empty data.

Any of these reappearing = redesign not done.

## 7. Hard do-nots

- Do **not** drop, rename, or re-route any feature/page without explicit
  Boss approval. Compatibility with the old system is maintained;
  the new design is implemented exactly, no shortcuts.
- Do **not** touch: production, `main` deploy, existing single-tenant
  DNS on `ecomate.bd`, Portainer endpoint 3 / stack `ecomate-web`
  (not staging), auth/OAuth/SMS configuration, billing/pricing logic.
- Do **not** put auth/config in Portainer env — console UI only.
- Do **not** resurrect Capacitor, mobile-builder/mobile-download,
  `mobile_distribution*`, or non-storefront PWA/service-worker/manifest/
  install code (removed 2026-12-04; storefront PWA stays).
- Do **not** create feature branches. Branches are `main` (production)
  and `staging` (work) only.
- Do **not** commit secrets or credential markers; grep before pushing.
- Do **not** claim done from a preview or a green build alone — live
  staging proof is required (see §8).

## 8. Gates and proof

Before push, run the full affected gate set available — never treat a
syntax check as proof:

- `apps/admin`: `npm run typecheck`, `npm run build`, `npm test`
  (Vitest). Bare `npx tsc --noEmit` in `apps/admin` checks nothing
  (root tsconfig has `"files": []`) — never accept it as evidence.
- Backend touched ⇒ full relevant Jest suites, not only new specs.
- Grep old expectations for changed behaviour; update tests in the same
  change.
- CI: Build Images with `runner=github` only (never Mac self-hosted).
  Build only affected images (path filters / matrix), do not rebuild
  unchanged work.
- After deploy: verify the live tenant surface yourself (hard reload),
  every variant/state, not screenshots from Boss. Services on `:latest`
  may not restart on spec-unchanged deploys — verify task timestamps.

## 9. Page-by-page gap log (template)

While redesigning, record every inner-page gap here (or in a linked file
under `docs/`) — page, gap, optimisation opportunity, severity,
fixed now / later. Inner-page fixes may land later; the log may not be
skipped.

Filled 2026-12-04 and **closed the same day**: **[`docs/tenant-admin-gap-log.md`](tenant-admin-gap-log.md)**
— every `apps/admin/src/features` directory audited, then fixed in priority
order (4×P1 → 28×P2 → 15×P3 + one added row), gates green between phases.
The only open items are reported sub-items needing a decision (expenses
list filters = backend API change; shipments status options; chats demo
deletion; notifications settings delete) — see the log's "Still open".

## 10. Acceptance

- Sidebar + shell match console quality in light and dark, mobile and
  desktop, with tenant brand accent, no clipping/truncation, +/− only.
- No route/feature/permission lost; Sales Channels and Landing Pages
  placement unchanged.
- §6 defects absent on live staging re-audit.
- Gap log (§9) filled for every page visited.
- Gates (§8) green; staging deployed and live-verified; merge to `main`
  still pending Boss sequence, production **not** deployed.
