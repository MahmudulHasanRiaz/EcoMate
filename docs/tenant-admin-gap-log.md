# Tenant Admin — Inner-Page UI Gap Log

Filled during the console-like redesign round (2026-12-04), as required by
§9 of `docs/tenant-admin-redesign-spec.md`. **Status 2026-12-04: all 47
logged rows are fixed** — 4 P1, 28 P2 and 15 P3 in the same day's
follow-up round (P1 → P2 → P3 order enforced, gates green between
phases). **Four sub-items were reported open at that point; the
backend/platform round later the same day closed two** (expenses filters
— the API already supported them, so the console was wired with no
backend/API change; notifications-settings delete confirm + onError).
**Two remain open pending a decision**: the shipments-dialog status
options and the chats demo deletion (details under "Still open").
Muse's live staging re-audit after redeploy may append new rows — the
2026-12-05 live-audit rows are in §C.

Method: three parallel code audits covering **every feature directory**
under `apps/admin/src/features` (static code review), then a fix round of
four parallel agents on disjoint file sets plus direct fixes — every diff
reviewed, every touched file parse-checked, admin gates green
(typecheck / Vitest **2085/2085** / build). Severity: **P1** untruthful
state or crash (release-blocking class), **P2** real UX/truthfulness
gap, **P3** polish.

Cross-cutting patterns fixed once and replicated:

- **Error-as-zero lists** — every affected list now renders a classified,
  retryable error state (`classifyApiError` + Retry) BEFORE any empty state,
  and a stale-data banner when previous data exists. Reference pattern:
  `inventory/index.tsx`.
- **Searchable pickers** — every dynamic dropdown >~5 options now uses the
  shared `SearchableSelect`; fixed ≤5-option lists untouched.
- **Raw enum/UUID values** — label maps everywhere; ids only in `title`
  tooltips; a UUID fragment never renders as a name ("Unknown product",
  "Uncategorized", "Unmatched order", "—").

## A. P1 — untruthful state / crash — ALL DONE

| Page / route | Gap found | Fix | Severity | Status |
|---|---|---|---|---|
| Payroll `/hr/payroll` | Query error rendered "No payslips generated yet" — a payroll outage read as "no data" | Classified error card + Retry before the empty state | P1 | **Done** |
| Dashboard → System Alerts widget | Hardcoded `error={undefined}`: failed alert sources collapsed to `[]` and the widget claimed "System Healthy" | Real query errors through WidgetShell (banner-over-data / full error card + Retry); "System Healthy" only when every source succeeded; "Status unavailable" otherwise. Regression-tested (4 states) | P1 | **Done** |
| Channels → store detail, Orders tab | Hardcoded green "Synced" pill for every order, contradicting the failed-delivery chips/table above | Column removed — the ingested-order list has no truthful per-order sync state (`syncStates.states` is product-keyed; adding one = API change, reported). Real signal stays in the Sync chips + Failed deliveries / Sync pending tables | P1 | **Done** |
| Dispatch `/op/dispatch` | `useAuthStore` called inside the per-row actions cell — hook count changed with page row count ⇒ React crash on page-size change | Role read once at component top. Regression test renders 10 rows → re-renders 4 | P1 | **Done** |

## B. P2 — controls that don't scale / behaviour gaps — ALL DONE

| Page / route | Gap found | Fix | Severity | Status |
|---|---|---|---|---|
| Employee pickers: commissions earnings, HR Leave (×2), HR Attendance (×3) | Non-searchable selects fed with up to 100 employees | `SearchableSelect` (loading states wired, value semantics preserved) | P2 | **Done** |
| Accounting account pickers: journal entries, chart of accounts, reports, expenses, expense categories | Non-searchable selects capped at 200 — accounts beyond 200 unpickable | `SearchableSelect` with code·name labels (+ type subLabel where the old grouping showed it) | P2 | **Done** |
| Employees edit dialog | Department / Designation / Access Preset selects non-searchable | `SearchableSelect` | P2 | **Done** |
| Convert lead | Native selects with 64 districts / 100+ thanas | `SearchableSelect` + real loading states; thana resets on district change (preserved) | P2 | **Done** |
| Landing Pages editor | Native product `<select>`; Product Grid made operators paste raw UUIDs; UUID-fragment chips | `SearchableSelect` checkout-form picker; new debounced product-search picker for Product Grid; "Unknown product" instead of UUID fragments | P2 | **Done** |
| Shipments | Fixed 10 rows ever visible, no pager; silent save failures; free-text courier input; raw status enums | Wired pager + `meta.total`; `onError` toast with classified message; fixed courier Select (shared `ALL_COURIERS` + dynamic legacy-value entry); `SHIPMENT_STATUS_LABELS`. **Still open (decision, "Still open" item 1):** the dialog offers `in_transit`/`returned`, which the backend `@IsIn` rejects (400), and omits `shipped`/`cancelled`; the form also resubmits the unchanged status, which the backend transition check rejects (same-status 400) — so editing an existing shipment fails today. Investigated, not changed: the fix alters submitted values | P2 | **Done** (data-flow note flagged) |
| Refunds ledger | Hardcoded 10 rows, no pager/total | `DataTablePagination` from API meta | P2 | **Done** |
| HR Careers applications | Raw `NEW/SHORTLISTED/…` enums in filters/badges/stepper/buttons; 50 rows with no pager while the header showed `meta.total` | Shared `APPLICATION_STATUS_LABELS` map (api.ts — one map, no circular import); `DataTablePagination` + page reset on filter change | P2 | **Done** |
| Destructive deletes: brands, attributes (+value removal), suppliers, coupons (+discounts), tags (incl. bulk) | Trash icon deleted permanently with no confirmation; several mutations had no `onError` | All routed through `ConfirmDialog` naming the item; missing `onError` toasts added | P2 | **Done** |
| Customers expanded row | Summary error rendered ৳0.00 / 0 orders as authoritative; plain "Loading..." row | Error branch with classified message + Retry (full + stale-banner paths); loader row | P2 | **Done** |
| Security dashboard | On API failure `SummaryCards` returned null and panels silently vanished | `WidgetError`/`StaleDataBanner` threaded into all 5 panels with refetch | P2 | **Done** |
| Apps page | Static catalog presented as live integrations with dead Connect buttons and fake "Connected" states | Truthful: "Planned" badge, disabled Connect with "Integration coming soon", disclosure line under the title | P2 | **Done** (truthful-labeling fix; wiring real integrations is a product decision, not a UI fix) |
| Marketing KPI cards | No loading/error state — `money(undefined)` rendered fake "৳0.00" / "0 impressions · 0 clicks" | Skeletons until resolved; classified error cards with Retry; stale-data banner | P2 | **Done** |
| Size Charts editor | Hardcoded light styles — focused cell invisible in dark mode | Theme tokens (`bg-muted/40`, `border-border`, `focus:bg-background`, destructive-soft hover); zero gray/white literals left | P2 | **Done** |
| Employee detail | "Employee.salary (mirror): …" developer label exposed an internal column name | "Recorded base salary: …" | P2 | **Done** |

## C. P2 — raw technical values in the UI — ALL DONE

| Page / route | Gap found | Fix | Severity | Status |
|---|---|---|---|---|
| Courier Settlement → invoice detail, Activity tab | Raw `JSON.stringify(a.detail)` + raw `a.action` badge + raw `accountingStatus` in Overview | Label maps ("Accounting posted"…); detail as humanized key:value chips, raw JSON only in `title` | P2 | **Done** |
| Payroll list row badge | Raw payslip status code | Shared `PAYSLIP_STATUS_BADGE` labels | P2 | **Done** |
| HR Attendance → Devices tab | Raw device sync status badges | `SYNC_STATUS_LABELS` (Idle/Connected/…/Sync failed), tones unchanged | P2 | **Done** |
| Commissions report | Raw order status badge + raw transition codes as audit "Action" | `ORDER_STATUS_LABELS` + humanizer; "Confirmed → Packed" style | P2 | **Done** |
| Expenses list & Courier Settlement import wizard | Raw 8-char UUID fallback chips | "Uncategorized" (expenses, incl. the summary tile) / "Unmatched order" (import wizard, id in `title`) | P2 | **Done** |
| Returns list + detail | Raw status/type/source enums; bare UUID fragments | Label maps (filters keep raw values — API shapes unchanged); "—"/"Unknown product" + id tooltips | P2 | **Done** |
| Exchanges list | Raw courier status (`steadfast · HANDED_OVER`) | Local `DISPATCH_STATUS_LABELS` + `COURIER_LABELS` mirrors (no new cross-feature import); unknown values fall back to raw, never blank | P2 | **Done** |
| Dispatch metrics strip | Uppercase raw codes; on error the whole strip silently vanished while the table showed rows | `DISPATCH_STATUSES` labels; explicit retryable error chip instead of `return null` | P2 | **Done** |
| Dispatch table ID column | Raw UUID fragment as row identity, no tooltip | `title` with the full id on the ID cell | P2 | **Done** |
| Security timeline & top offenders | Raw event-type codes; raw `actorId` UUID as offender value | `EVENT_TYPE_LABELS` + humanizer (raw code kept in `title`); actor renders "—" with id tooltip (no new API calls) | P2 | **Done** |
| Marketing list badges | Raw platform enums (ACTIVE/PAUSED; running/error/never) | `campaignStatusLabel`/`syncStatusLabel` human maps, tones unchanged | P2 | **Done** |
| Dashboard System Alerts copy | "payment status is PENDING (৳…)" raw enum in alert text | "payment is awaiting confirmation (…)" | P2 | **Done** |

## D. P2 — language — DONE

| Page / route | Gap found | Fix | Severity | Status |
|---|---|---|---|---|
| Purchases, Settings → shipping (incl. removing the Bengali district dataset — display/search use `name` only), Marketing help, Business-analytics help, Help Center (chrome **and** the Shopify tutorial body, incl. Banglish), Settings → subscription quota banner | Bengali/Banglish mixed into otherwise-English pages | Translated to English; verified 0 Bengali-script hits in all touched files (৳ retained). `orders/create.tsx` + `order-detail-page.tsx` verified to contain none (only ৳). Tests asserting the old copy updated in the same change (quota banner, analytics help, help-center) | P2 | **Done** |

## E. P3 — polish — ALL DONE (one flagged sub-item)

| Page / route | Gap found | Fix | Severity | Status |
|---|---|---|---|---|
| Channels POS showroom modal | Stacked dialog kept the outer custom X visible — two close X buttons | Outer X hidden while a nested dialog is open (`nestedOpen` state) — exactly one close per level | P3 | **Done** |
| Errors page | Raw `error.message` dumped in a `<pre>` | Friendly message; details to `console.error` only | P3 | **Done** |
| Media / feeds / notifications error toasts | Raw axios strings ("Request failed with status code 500") | `classifyApiError(e).message` as the fallback everywhere | P3 | **Done** |
| Media gallery header | Fake "0 files" during load | Count only when `meta` exists, otherwise "—" | P3 | **Done** |
| Reviews list | Truncated review text with no tooltip; empty-state `colSpan={7}` in an 8-column table | `title` tooltip; colSpan 8 | P3 | **Done** |
| Refunds & support lists | Reason/Subject truncated without tooltip | `title` tooltips (only when a value exists) | P3 | **Done** |
| Orders custom-rows button, product form | `✓` / `⚠` text glyphs as icons | Lucide `Check` / `TriangleAlert` (+ aria-label added to the icon-only button) | P3 | **Done** |
| Floating bars/chips: orders, incomplete leads, products, duplication review, customer detail | `rounded-2xl` inconsistency (both map to 6px via the token remap — consistency only, no visual change) | Normalized to `rounded-xl`; radius tokens untouched | P3 | **Done** |
| Order statuses settings | Inline saves with no feedback; dead `GripVertical` implying reorder; no empty state | `onError` toast on the update mutation; grip removed; empty state added | P3 | **Done** |
| Expenses list | No filters (category/date/status); summary showed an "Unknown" tile for a deactivated category | Tile now "Uncategorized". **Filters closed 2026-12-04**: the earlier note was wrong — the API already exposed `categoryId`/`fromDate`/`toDate` (validated, Dhaka-day range, RLS tenant-scoped, tenant-first indexes). The console now wires a category picker + date range + Clear filters, resetting to page 1. No backend/API change; `EXPLAIN (ANALYZE, BUFFERS)` proof in the round report | P3 | **Done** |
| Commissions earnings table | Order cell truncated, no tooltip; raw UUID fallback | `title` with displayId/orderId; cell shows "—" instead of a UUID | P3 | **Done** |
| Careers application detail | CV download failed silently (try/finally, no catch) | Catch + error toast; finally reset kept | P3 | **Done** |
| POS reports/staff rows | Plausible-but-wrong "Staff member" on money rows | Neutral "—" with the raw id in `title` (DOM sites; CSV/terminal text gets "—" too) | P3 | **Done** |
| HR Help troubleshooting list | ❌ emoji as bullet icons (page intentionally whole-page Bengali — untouched) | Lucide `AlertCircle`, destructive tone | P3 | **Done** |
| Chats page | Static demo conversations (randomuser.me avatars, fake messages) with dead buttons | Verified the demo component is unreferenced (no route renders it, no sidebar entry) — left in place per the no-drop rule; the route placeholder is now truthful: "Messaging inbox — Not available yet — the Unified Inbox Workplace is a planned add-on." Replace with the real Workplace in the Unified Inbox round (roadmap §7) | P3 | **Done** (truthful placeholder; demo deletion needs Boss approval) |

## Added during the round (was missed in the original audit)

| Page / route | Gap found | Fix | Severity | Status |
|---|---|---|---|---|
| Dispatch row menu | "View" menu item had no handler — dead affordance on every row | Link to the order detail for matched dispatches ("View order"); unmatched rows show "Assign to order…" | P2 | **Done** |

## C. Live staging audit round (2026-12-05) — reported defects fixed

Rows reported against the live staging tenant admin (Muse's post-deploy
re-audit). Every row is fixed in the same commit as the platform round
(`docs/remaining-work-roadmap.md` §0.3); new regression tests named per
row.

| Page / route | Gap found | Fix | Severity | Status |
|---|---|---|---|---|
| Landing Pages | Page title rendered twice — once in the shell `Header`, once as the page `<h2>` | Header keeps only the right-hand cluster (title lives once, in the page body, per the products/shipments convention) | P2 | **Done** |
| Dashboard → KPI strip | Server returning `statusCounts: []` (tenant with no configured order statuses) collapsed the whole strip into an empty row — `??` never catches an empty array | An empty catalogue is treated as "unknown": the known statuses render with `—` values (never a fake 0, so the zero-filter cannot hide them). Test: `statusCounts: []` on a non-today preset renders cards | P2 | **Done** |
| Dashboard → Activity log | Recent activity printed the literal customer name "Unknown" for every guest / external-store order | Name comes from the order-time snapshot via the shared `orderRecipientRawName()` (D-A rule: the snapshot is the sole live source for order-scoped reads), `"Unknown"` only when the order carries no name at all. 2 backend tests | P2 | **Done** |
| Dashboard → Low Stock | Low stock appeared twice: the dedicated Low Stock widget *and* a "Critical Inventory Warning" summary inside System Alerts, both on `/op/overview` and both calling `GET /dashboard/low-stock` | System Alerts is payment/refund backlogs only; the dedicated widget is the single low-stock surface (also removes a duplicate API call). `SystemAlerts` tests unchanged + still green | P2 | **Done** |
| Purge all cache | Floating bottom-right button sat in the same corner as (and underneath) sonner toasts and the courier-settlement value inspector — the control was covered by the feedback it triggered | Portalled into the header's actions slot via the shared `useHeaderSlot()` (the "never float" rule already used by the attendance clock); slot added to `Header`. Tests updated to mount the slot | P2 | **Done** |
| Sales Channels → Overview vs tabs | Counts disagreed: (a) the Website tab rendered `0 connected / 0 need attention / 0 stores total` while loading (every other tab shows a skeleton), (b) connect/disconnect/reconnect invalidated `['stores']` but never `['channels-overview']`, so the Overview cards stayed stale, (c) the showroom modal showed `${online}/${ALL terminals}` while the Overview card and the showroom row count ACTIVE terminals only, (d) the Overview open-issue roll-up and the Issues badge windowed the same 500 rows in different orders | (a) `CountSkeleton` (now shared/exported) on every count on that tab; (b) one shared `invalidateChannelCounts()` used by every channel mutation; (c) active-only terminals everywhere; (d) `orderBy: { lastSeenAt: 'desc' }` on the overview + `/stores` aggregate queries, matching `GET /sync/issues` | P2 | **Done** |
| Settings → Personal → Appearance | A second theme control (local `light/dark` select) that never reached the theme provider — the header toggle and this one had different option sets and could disagree | One theme state: the card reads/writes the shared `ThemeProvider` (light/dark/system, applies immediately, Save persists the same value). Header `ThemeSwitch` meta colour now keys off the RESOLVED theme | P2 | **Done** |
| Sidebar (short viewports) | At heights where header + footer exceed `h-svh`, the sidebar footer/account block was pushed out of the fixed column with no way to scroll to it | The sidebar column (desktop + mobile drawer) is a scroll container (`overflow-y-auto`), so nothing is unreachable | P2 | **Done** |
| Store modal → Orders tab | The "Orders in EcoMate" chip counted ingested (external) orders all-time while the table below reported `meta.total` (every order for the store) — two numbers for one label in one panel | `SyncChips` accepts the table's own population (`all`), so chip and table can never disagree; "Ingested" stays the external subset | P2 | **Done** |
| Store modal → Sync tab | Each failed run was listed twice — once in the runs table, once re-printed verbatim in a "Needs attention" block (plus a hidden `colSpan` duplicate of the sentence inside every failed row) | Duplicate block + hidden cell removed; a one-line "N sync runs need attention — see the failed rows above" keeps the signal | P2 | **Done** |
| Store modal → Activity tab | Read only exception/audit tables (issues, overrides, attempts), so a normally-syncing store showed three empty cards | New "Recent sync activity" card from the store's sync-run history (the source that always has rows); the exception cards stay below | P2 | **Done** |
| Dark mode (contrast) | Light-only palette classes with no dark counterpart (`bg-emerald-50 border-emerald-200 text-emerald-700`, `bg-red-100 text-red-700`, `bg-amber-50 text-amber-800`, …) rendered unreadable on dark surfaces; packing used four **invalid** Tailwind steps (`zinc-550/450/350/250`) that applied no colour at all | Converted to the theme-aware design tokens the repo already defines (`bg-success-soft border-success-border text-success-ink`, `bg-danger-soft/…`, `bg-warning-soft/…`) in monitoring, import-orders, import-products, inventory transfers + bulk adjust, settings/inventory, order-source-policy, landing-pages; every invalid palette step removed app-wide (packing index + HoldModal). Repo grep for invalid steps is now empty | P2 | **Done** |
| Login (reload) | Reload painted the default brand colour + light theme first, then swapped to the tenant brand/theme ("branding/theme flash") | Final colour from the first paint: the `index.html` boot script applies the stored theme class and the cached accent to the boot skeleton; `main.tsx` applies `brandAccentVars()` from the cache before React renders; `usePublicBranding()` is seeded from the same cache (`initialData`, marked stale so the fresh value still loads); `ThemeProvider` uses `useLayoutEffect`. 11 + 3 new tests | P2 | **Done** |

**Noted, not fixed (logged for a later pass):**

- Hardcoded palette shades remain in ~330 lines of *other* feature code
  (HR dashboards, employees/performance tabs, print templates,
  channels/channel-pages, settings/tracking) — same contrast class as the
  row above, but outside the reported surfaces. Fix in the same way
  (design tokens) when those pages are next touched. Print templates
  (`invoice-template`, `sticker-template`) hardcode black/greys
  deliberately (white paper) and are exempt.
- `bg-white` logo/image tiles (payment-logo, brands, gateways, media
  previews) intentionally stay light so brand marks stay legible on dark
  surfaces; review per-component if that ever reads as a contrast gap.
- `text-muted-foreground/{30..70}` low-opacity text (53 uses) can dip
  below AA on dark; not part of this report.
- Sales-channel open-issue roll-ups are still capped at 500 rows per
  source (ordered consistently now). Move to a server-side count when an
  operator ever exceeds it.
- `components/layout/app-title.tsx` exports a second sidebar-collapse
  button (`ToggleSidebar`) that is never mounted — the live triggers are
  the header `SidebarTrigger`, the `SidebarRail` and `Cmd/Ctrl+B`. Dead
  code, so it must be removed rather than wired; removal needs the
  no-drop approval (same rule as the chats demo).

## Still open (reported, needs a decision — not silently done)

**Closed in the backend/platform round (2026-12-04):**

- ~~Expenses list filters~~ — **DONE.** The API already supported
  `categoryId`/`fromDate`/`toDate` (validated, Dhaka-day range, RLS
  tenant-scoped); the console is now wired to them — no backend/API
  change. PLAN evidence: `Expense_tenant_id_categoryId_idx` and
  `Expense_tenant_id_expenseDate_idx` index scans with the RLS
  predicate in the Index Cond, 300 000 synthetic rows, non-superuser
  role (`EXPLAIN (ANALYZE, BUFFERS)`, max 2.3 ms).
- ~~Notifications settings delete~~ — **DONE.** Trash opens the shared
  `ConfirmDialog` naming the type + channel, with an `onError` toast;
  the instant delete is gone.

**Still open — needs a decision (reported, not silently done):**

1. **Shipments dialog status options** — the dialog offers
   `in_transit`/`returned` (rejected by the backend
   `@IsIn(SHIPMENT_STATUSES)`, HTTP 400) and omits `shipped`/`cancelled`.
   Independently, the form always resubmits the unchanged status, which
   the backend transition map rejects (same-status 400) — so editing an
   existing shipment fails today. Fix options (backend returns
   `allowedTransitions` vs. an admin-mirrored map + omit-unchanged)
   change submitted values, so this needs a decision before code.
2. **Chats demo component deletion** — unreferenced dead code
   (`features/chats/`); removing files needs explicit Boss approval per
   the no-drop rule.

## Audited clean (no real gaps found)

`products`, `categories`, `combos`, `inventory` (all 13 pages — best in
class), `payments`, `dispatch dialogs`, `import-orders`, `import-products`,
`purchases`, `print`, `departments`, `designations`, `hr-dashboard`,
`hr-performance`, `hr-shifts`, `hr-schedule`, `hr-ledgers`,
`courier-settlement` panels, `analytics` widgets, `commissions` index +
rule dialog, `business-analytics`, `users`, `tasks`, `blocking`,
`access-presets`, `gateways`, `cache-purge`, `my-profile`, `notifications`,
`feeds`, `scanner`, `auth-settings`, `channels` (post-fix), `landing-pages`
list/table, `campaigns`.

## D. P0 cross-tenant shell + re-audit round (2026-12-05 night)

Live proof: Features owner (`trendybazar.b@gmail.com`) via Google OAuth on
`zammam.com/admin` (Canary) opened the dashboard shell — most menus hidden,
KPIs failed (API denied data), but the shell itself must never render for a
non-member. Root cause: `AuthenticatedLayout` rendered on BA session
(identity) alone; the `/auth/me` membership check failure was swallowed
when `isSignedIn` was true. Fix: layout gates on verified `/auth/me`
success for this host before shell/data/entitlements render; failure =
clear "No access to this store" screen. Covers OAuth return, email-code,
password (`completeSignIn` now names the 403 case) and direct
`/admin/op/*` URLs. Backend guard already 403s `ORG_NOT_MEMBER`
(negative tests exist); new frontend negative test added.

Also fixed from the same re-audit: email-code send failure was silent
(error only rendered on the code stage) — now inline + toast; KPI tiles
stretch to fill the row (no large empty card area); dashboard date label
no longer clipped by an overflow container; Low Stock identical rows
deduped + "No SKU" fallback; duplicate Toggle Sidebar (`SidebarRail`
removed, header trigger remains); Website/Sync count text as single
template strings (spacing); dark `--ink-muted` lightened for contrast.
Live re-verification pending deploy.

## §E Access-path latency (2026-12-06)
No-access result was correct but slow. Root causes were round-trips, not
missing tenant-DB indexes (profile/employee/BA lookups are unique/PK):
frontend waterfalled useSession -> /auth/me plus two org hooks; backend
membership used BA get-full-organization (every member); getSession had
no in-flight dedupe and no keep-alive; guard ran profile/membership
serially; permission loader re-read moduleAccess + full preset row;
entitlements did a linear registry scan. Fixed: parallel /auth/me,
deferred imperative org fetch, single-row internal membership endpoint
+ composite member(organizationId,userId) index, session dedupe +
keep-alive, parallel guard reads, narrow permission selects,
resolveById map lookup. Cache TTLs/revocation semantics unchanged.
