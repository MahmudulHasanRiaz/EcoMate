# Tenant Admin — Inner-Page UI Gap Log

Filled during the console-like redesign round (2026-12-04), as required by
§9 of `docs/tenant-admin-redesign-spec.md`. This round fixed the sidebar and
the shell (spec priorities 1–2); every inner-page gap below is **logged for
a follow-up round** — spec: "fixing every inner page can come later; noting
them now is mandatory".

Method: three parallel code audits covering **every feature directory**
under `apps/admin/src/features` (static code review, not a live staging
audit — the live re-audit after redeploy is Muse's step per spec §8 and may
add rows). Severity: **P1** untruthful state or crash (release-blocking
class), **P2** real UX/truthfulness gap, **P3** polish. "Later" rows are
ordered P1 first in the follow-up round.

Cross-cutting patterns worth fixing once and replicating (agents' shared
conclusion):

- **Error-as-zero lists** (row A4): many list pages render the empty state
  ("No … yet") when the query *errors*, and a green pulsing "Live" chip
  while failing. Fix once in the shared list pattern (the
  `inventory/index.tsx` isError + Retry banner is the in-repo reference),
  then replicate.
- **Non-searchable dropdowns with dynamic >5 options** (rows B1–B4):
  `SearchableSelect` already exists and is proven — swap-in work.
- **Raw enum/UUID values in UI** (rows C1–C10): label maps exist in most
  modules; missing ones need the same treatment.

## A. P1 — untruthful state / crash (fix first in the follow-up round)

| Page / route | Gap found | Optimisation | Severity | Now / later |
|---|---|---|---|---|
| Payroll `/hr/payroll` (`features/payroll/index.tsx`) | Query error renders "No payslips generated yet" + empty summary — a payroll outage reads as "no data" | `isError` branch with retry banner before the empty state (inventory pattern) | P1 | later |
| Dashboard → System Alerts widget (`features/dashboard/widgets/SystemAlerts.tsx`) | Hardcodes `error={undefined}`: failed payments/refunds/stock queries collapse to `[]` and the widget claims "System Healthy — All processes operating normally" | Pass query errors into the WidgetShell error path; show "Status unavailable" instead of a healthy claim | P1 | later |
| Channels → store detail, Orders tab (`features/channels/store-detail.tsx`) | "Sync" column renders a hardcoded green "Synced" pill for every order, contradicting the page's own failed-delivery chips and `syncStates.orderCounts` | Bind to the real per-order delivery state or drop the column | P1 | later |
| Dispatch `/op/dispatch` (`features/dispatch/dispatch-table.tsx`) | `useAuthStore` is called inside the row `cell` renderer — hook count changes with page row count (10-row page → last 4-row page) ⇒ React "Rendered more hooks" crash | Read the role once at component top, pass into the column def | P1 | later |

## B. P2 — controls that don't scale / behaviour gaps

| Page / route | Gap found | Optimisation | Severity | Now / later |
|---|---|---|---|---|
| Employee pickers: commissions earnings table, HR Leave (×2), HR Attendance (today state, adjustments, devices) | Non-searchable Radix Select fed with up to 100 employees (spec: >~5 options must be searchable) | Reuse the proven `SearchableSelect` | P2 | later |
| Accounting account pickers: journal entries, chart of accounts, expenses, expense categories, accounting reports | Non-searchable account selects capped at 200 — accounts beyond 200 unpickable, silently | Shared searchable account combobox (group by type) | P2 | later |
| Employees edit dialog (`employees/components/edit-employee-dialog.tsx`) | Department / Designation / Access Preset selects non-searchable dynamic lists (create form already uses SearchableSelect for manager) | Switch the three to `SearchableSelect` | P2 | later |
| Convert lead (`orders/convert-lead.tsx`) | Native `<select>` with 64 districts / 100+ thanas — no search | `SearchableSelect` (already used elsewhere in the same flow) | P2 | later |
| Landing Pages editor — checkout form (`landing-pages/index.tsx`) | Native `<select>` fed with assigned products (up to 20); Product Grid section makes operators paste raw product UUIDs, chips show `pid.slice(0,8)` as the name | `SearchableSelect` product picker (same as Template picker above); show "Unknown product" instead of a UUID fragment | P2 | later |
| Shipments `/op/shipments` (`shipments/index.tsx`) | Pagination state fixed — only the first 10 shipments ever show, no pager/total; save mutation has no `onError` (silent failure); courier is a free-text input that breaks courier colour/filter mapping | Wire pager + meta.total; error toast; fixed courier Select like dispatch | P2 | later |
| Refunds ledger (`refunds/index.tsx`) | Hardcoded `perPage: 10`, no pager/total — rows beyond 10 invisible in a "ledger" page | Pager + total (API meta already returned) | P2 | later |
| Destructive deletes: brands, attributes, suppliers, coupons, tags (bulk) | Trash icon permanently deletes with no confirmation (inconsistent with products/combos/purchases); several delete mutations have no `onError` (silent failure) | Route through `ConfirmDialog`; add error toasts | P2 | later |
| Customers expanded row (`customers/index.tsx`) | `CustomerDetail` handles only loading — a summary error renders ৳0.00 / 0 orders as authoritative figures | Error state with retry, distinct from empty/loading | P2 | later |
| Security dashboard (`security/components/*`) | No error surfaces: on API failure `SummaryCards` returns null and Trends/Offenders/Timeline vanish — error-as-blank page | Thread `isError` into each component (WidgetShell banner + retry) | P2 | later |
| Apps page (`apps/index.tsx`) | Whole catalog is a static hardcoded list with fake "Connected" states and dead Connect buttons — presented as live integrations | Wire real integration flows or gate behind a real app registry (untruthful today) | P2 | later |
| Marketing dashboard KPI cards (`marketing/index.tsx`) | No loading/error state on the KPI query; `money(undefined)` renders fake "৳0.00" and "0 impressions · 0 clicks" while loading or on failure | Skeletons until resolved; error banner with Retry | P2 | later |
| HR Careers applications (`hr/careers/*`) | Status filter options, badges, stepper pills and buttons show raw enums (`NEW`, `SHORTLISTED`…); `perPage: 50` with **no pager** — rows past 50 unreachable while the header shows `meta.total` | `STATUS_LABELS` map; add pagination | P2 | later |
| Size Charts editor (`size-charts/index.tsx`) | Editor table uses hardcoded light styles (`bg-gray-50`, `focus:bg-white`, `hover:bg-red-100`) — in dark mode a focused cell is white bg + light text, invisible while typing | Theme tokens instead of gray/white literals | P2 | later |
| Employee detail (`employees/components/employee-detail.tsx`) | Developer-facing label: "Employee.salary (mirror): 10,000 ৳" exposes an internal column name | User wording ("Recorded base salary") | P2 | later |

## C. P2 — raw technical values in the UI (one row per surface)

| Page / route | Gap found | Optimisation | Severity | Now / later |
|---|---|---|---|---|
| Courier Settlement → invoice detail, Activity tab | Raw `JSON.stringify(a.detail)` as activity detail + raw `a.action` badge + raw `accountingStatus` (e.g. `ACCOUNTING_POSTED`) in Overview figures | Label maps; render detail as key:value chips, JSON behind a tooltip | P2 | later |
| Payroll list row badge | Raw payslip status code (`draft`/`approved`/…) while detail views already use proper labels | Reuse `PAYSLIP_STATUS_BADGE` | P2 | later |
| HR Attendance → Devices tab | Raw device sync status badges (`IDLE`/`CONNECTED`/`FAILED`…) | Label map alongside the existing colours | P2 | later |
| Commissions report | Raw order status in drilldown badge; raw transition codes (`CONFIRMED → PACKED`) as the audit "Action" | Humanize via label maps | P2 | later |
| Expenses list & Courier Settlement import wizard | Raw 8-char UUID fallback chips when a relation is missing (`categoryId.slice(0,8)`, `orderId.slice(0,8)`) | "Uncategorized" / "Unmatched order" chips | P2 | later |
| Returns list + detail | Raw status/type/source enums in filters and badges; bare UUID fragments for unresolvable rows | Label maps; friendly "—" or copyable-ID chip | P2 | later |
| Exchanges list | Dispatch column renders raw courier status (`steadfast · HANDED_OVER`) while dispatch-table has a proper label map | Reuse `DISPATCH_STATUSES` labels | P2 | later |
| Dispatch metrics strip | Chips show uppercase raw codes (`ASSIGNED TO RIDER`, `PICKUP FAILED`); on query error the whole strip silently disappears while the table still shows rows | Label map; skeleton/error chip instead of `return null` | P2 | later |
| Dispatch table ID column | Row identity is a raw UUID fragment with no copy/tooltip | CopyButton + tooltip or the dispatch number | P2 | later |
| Security timeline & top offenders | Raw event-type codes in `<code>` chips; raw `actorId` UUID as offender value | Event-type label map; resolve actor to name/email or mask | P2 | later |
| Marketing list badges | Raw platform enums: `ACTIVE`/`PAUSED`, sync status `running`/`error`/`never` | Human labels ("Active", "Never synced") | P2 | later |
| Dashboard System Alerts copy | Alert text embeds the raw enum: "payment status is PENDING (৳…)" | Humanize ("payment still awaiting confirmation") | P2 | later |

## D. P2 — language

| Page / route | Gap found | Optimisation | Severity | Now / later |
|---|---|---|---|---|
| Purchases (invoice no. helper, supplier placeholder, Short Close dialog), Orders create/detail, Settings → shipping, Marketing help, Business-analytics help, Help Center, Settings → subscription quota banner | Bengali sentences mixed into otherwise-English pages — violates the one-language-per-page rule (whole-page Bengali pages such as HR Help are intentional) | Pick one language per page: translate the Bengali fragments to English (or ship a parallel bn locale) | P2 | later |

## E. P3 — polish

| Page / route | Gap found | Optimisation | Severity | Now / later |
|---|---|---|---|---|
| Channels POS showroom modal | Stacked dialog ("Edit showroom") keeps the outer custom tab-bar X visible — two close X buttons | Hide the outer X while a nested dialog is open | P3 | later |
| Errors page (`errors/general-error.tsx`) | Dumps raw `error.message` (axios/network internals) in a `<pre>` to users | Friendly message; details to console/telemetry only | P3 | later |
| Media / feeds / notifications error toasts | Fallback `(err as Error)?.message` surfaces raw axios strings ("Request failed with status code 500") | `classifyApiError(e).message` as the single fallback | P3 | later |
| Media gallery header | "{total \| 0} files" renders a fake "0 files" during load | CountSkeleton or "—" while loading | P3 | later |
| Reviews list | Review text truncated at 250px with no tooltip and no detail view; empty-state row `colSpan={7}` in an 8-column table | Tooltip/expandable row; fix colSpan | P3 | later |
| Refunds & support lists | Reason/Subject cells truncated without tooltip | `title={…}` tooltip | P3 | later |
| Orders custom-rows input, product form | `✓` / `⚠` text glyphs used as icons | Lucide `Check` / `TriangleAlert` | P3 | later |
| Floating bars/chips: orders, incomplete leads, products, dispatch duplication review, customer detail | `rounded-2xl` (16px) on small chips/bars — above the 6px token scale | `rounded-xl` (6px token) | P3 | later |
| Order statuses settings | Inline saves have no `onError`; `GripVertical` implies drag-reorder with no handler; no empty state | Error toast; remove grip or implement reorder; empty state | P3 | later |
| Expenses list | No filters (category/date/status/search); summary shows an "Unknown" tile when a category was deactivated after use | Add filters; label orphaned categories "Uncategorized" | P3 | later |
| Commissions earnings table | Order cell `truncate` with no tooltip — clipped displayIds unrecoverable | Add `title` | P3 | later |
| Careers application detail | CV download has `try/finally` with no `catch` — silent failure, no toast | Catch + toast error | P3 | later |
| POS reports/staff rows | `staffName()` falls back to a plausible-but-wrong "Staff member" on money rows | Neutral "—" marker (removed staff) | P3 | later |
| HR Help troubleshooting list | ❌ emoji used as bullet icons (page otherwise whole-page Bengali — intentional) | Lucide `AlertCircle` in muted tone | P3 | later |
| Chats page (unrouted) | Static demo conversations (randomuser.me avatars, fake messages) with dead Video/Phone buttons; route renders a placeholder | Delete or wire to the real Unified Inbox before it ships | P3 | later |

## Audited clean (no real gaps found)

`products`, `categories`, `combos`, `inventory` (all 13 pages — best in
class: explicit isError + Retry everywhere), `payments`, `dispatch dialogs`
(create/assign/pickers), `import-orders`, `import-products`, `purchases`
(apart from D), `print`, `departments`, `designations`, `hr-dashboard`,
`hr-performance`, `hr-shifts`, `hr-schedule`, `hr-ledgers`, `courier-settlement`
panels (apart from C), `analytics` widgets, `commissions` index +
rule dialog, `business-analytics`, `users`, `tasks`, `blocking`,
`access-presets`, `gateways`, `cache-purge`, `my-profile`, `notifications`,
`feeds`, `scanner`, `auth-settings`, `channels` (apart from A/B rows),
`landing-pages` list/table, `campaigns`.

Notes: no `window.alert/confirm/prompt` anywhere in the audited features;
no radius violations beyond row E (the `admin-theme.css` remap keeps
`rounded-xl/2xl` classes at 6px); Bengali-script hits in
`channel-pages.tsx` are only the ৳ currency symbol, not text.
