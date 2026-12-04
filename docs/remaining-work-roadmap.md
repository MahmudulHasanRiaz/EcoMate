# EcoMate — Remaining Work Roadmap

Snapshot: **2026-12-04**. Staging head `719e59b5`
(`fix(channels): truthful store status, failed deliveries, activity,
empty section, today KPI zero`), build/deploy green. Merge
staging → `main` **pending**; production deploy **OFF** (Boss order:
full cleanup first, then merge, do not deploy main/production, continue
remaining work on `staging`).

Read with: `docs/tenant-admin-redesign-spec.md`,
`docs/local-agent-prompt.md`, `docs/deployment-guide.md`.
Update this file in the same change whenever state below changes.

## Order of work

### 0. Tenant admin redesign (FIRST — Boss, 2026-12-04)

Console-like sidebar + overall look; Sales Channels optimisation
pattern; page-by-page gaps noted in the spec's gap log (inner-page
fixes may follow later). Full requirements/do-nots:
`docs/tenant-admin-redesign-spec.md`. Implemented on Boss's local
machine by his local AI agent from `docs/local-agent-prompt.md`;
Muse then reviews, redeploys staging, and live-verifies.

### 1. Re-audit staging until clear

After redesign deploy: hard-reload Features tenant
(`features-test-store.staging.faah.net/admin/op/overview`) and audit
dashboard (KPI/widgets, no raw 403, classified errors, stale-data
behaviour), Sales Channels Overview/Website/POS/Messaging/Phone,
store modal all tabs/dialogs, POS showroom/terminals/reports,
Messaging/Phone, Landing Pages editor, whole sidebar (+/−, no arrows,
Landing outside Sales Channels), single modal X incl. stacked dialogs,
brand-accent contrast, low radius, truthful counts/status/last-sync,
Issues/Overrides/Media, clipping, date formats. Loop on defects;
do not call it clear until re-audit is clean. Known defect list:
spec §6.

### 2. Capacitor / dead-code sweep verification

Already done on staging (2026-12-04): `apps/capacitor` deleted,
`.github/workflows/build-mobile.yml` deleted, backend
`mobile-builder`/`mobile-download` unwired, `MobileBuild` model +
`mobile_builder` permission + `mobile_distribution*` catalogue entries
removed (additive migrations, history/invoices untouched), admin
Mobile App settings removed, admin+POS service worker/manifest/install
removed with old-SW unregister, Capacitor/PWA deps removed.
Storefront PWA preserved; footer app links only tenant-configured
Play/App Store URLs. Remaining: one final reference sweep for
Capacitor, mobile-builder, mobile-download, mobile_distribution,
non-storefront PWA/SW/manifest/install — preserve storefront PWA and
Flutter downloads. Dead-dependency removal is separate (see §6).

### 3. Pre-merge safety check

Verify no workflow auto-deploys production on push to `main`
(check every `.github/workflows/*` trigger + deploy jobs). This check
has **not** been completed yet. Do not merge before it passes.

### 4. Merge staging → main (no production deploy)

Merge commit preserving history if available. Do not delete
`staging`. **Do not deploy main/production.** Continue all remaining
work on `staging` after the merge. Production readiness is **not**
established: no proven prod build path/server setup; prod
DNS/TLS/OAuth/SMS/Turnstile unproven. Never touch existing
single-tenant DNS on `ecomate.bd`; only create new records.

### 5. Flutter apps — build order

Foundation (multi-app builds + permission system) → **Desktop
Packing** → **Order Management** → **POS last**.

Model (Boss, 2026-12-02): one Flutter codebase (`apps/packing`)
builds EcoMate (all-in-one), EcoMate Packing, EcoMate Order
Management, EcoMate POS; every app for Android, iOS, Windows, macOS,
Web (4×5). Module runs only if tenant package includes it **and**
user has permission; backend APIs enforce the same permission.
Access model: roles stay Owner/Admin/Employee (no `order_manager`
role); HR tenants use employee-management presets; non-HR tenants
get Packing Assistant / POS Manager / Order Manager toggles;
deactivate/reactivate with history preservation. Flutter POS replaces
React POS as primary (React stays backup) and must cover every current
POS feature + barcode scanner, receipt printer, cash drawer, card
machine, offline selling with sync. Courier booking belongs to Order
Management, never Packing. Accuracy over server savings: stock always
true, never wrong cached amounts. Downloads via landing `/download`
(auto-updated from GitHub builds); Play/App Store listings later.
Desktop Packing known gaps: bottom nav at all widths (no desktop
rail), single-column Queue/order page, no keyboard shortcuts, no USB
keyboard-wedge capture, printer BLE + network TCP only (no USB/system
spooler; iOS BLE/MFi only — document limits in help page).

### 6. Pending decisions / follow-ups (need Boss or external input)

- Manual store-reconnect entitlement bypass: close it or exempt OAuth
  reconnect too? (Recommendation: close the manual hole.)
- Dead dependencies: 31 truly dead + `@tiptap/extension-youtube`
  maybe-future; pins `fast-uri` 3.1.9 / `js-yaml` 5.4.2 — deliberate?
  Keep/drop YouTube extension?
- COD-row backend `deriveOrderDue` fix: queued, needs explicit Boss
  approval, separate commit. Silence is not approval.
- SMS: BulkSMSBD + Automas accounts/keys; Automas send/balance
  endpoint from support (never guess); UmmahHostBD API docs;
  MiMSMS whitelist approval follow-up.
- OAuth: GitHub/Facebook apps not created yet. One central redirect
  only (staging `auth.staging.em.commercians.com`, production
  `auth.em.commercians.com`); platform-level config default for all
  tenants; per-tenant custom OAuth is a future plan-gated feature.
- Shopify: persist rotated token pair to DB (provider has no
  credential writer yet).
- Per-app Flutter icons (all share EcoMate mark today); Android
  release keystore/signing (debug signing ⇒ Play Protect friction);
  store listings later.
- Terminal live Online/queue becomes real when POS app sends
  heartbeats (endpoint/UI already shipped).
- Auth-service fragility: OAuth config resolved once at boot, no
  retry — booting before platform-api leaves OAuth empty until restart.
- Boss retests pending: console Google + email-OTP login; APK install
  + OTP login → Canary, Change email, keyboard, app Google login;
  Canary Impersonate test.

### 7. Future architecture — Unified Inbox, agentic AI, Rust/Go (DISCUSSION PENDING)

Nothing in this section is final. Labels: **DECIDED** = Boss already
decided; **RECOMMENDATION** = Muse's proposal, not approved;
**PENDING** = needs Boss discussion before any build.

**Unified Inbox**
- DECIDED (adjacent): Sales Channels entities (Website/POS/Messaging/
  Phone Call) exist and feed order-creation selection; Messaging
  entities carry platform + name + handle + link/number.
- RECOMMENDATION: one inbox surface aggregating customer conversations
  from messaging channels (WhatsApp/Messenger/Instagram first), tied to
  customer + order context, assignment, canned replies, SLA/age
  indicators, and the same truthful-status pattern as Sales Channels
  (unread/awaiting/problem readable from the list). Sidebar placement
  reserved during the tenant-admin redesign; do not build the inbox in
  the redesign round.
- PENDING: which channels first, provider/API route per channel
  (official APIs vs aggregators), per-tenant credentials model
  (platform-shared vs BYO, like SMTP/SMS), pricing/package gating,
  message retention/privacy rules.

**Agentic AI (future)**
- DECIDED: nothing yet.
- RECOMMENDATION: tenant-scoped AI assistants as *tools with guardrails*,
  not autonomous operators — read actions free, write actions
  (reply to customer, change order, refund, courier booking) require
  human approval by default; every action audited with actor = agent +
  approver; strict tenant isolation (no cross-tenant data in prompts,
  retrieval, or memory); cost metered per tenant like SMS/email balance;
  provider/model configurable from console, never hardcoded keys in env
  or code; graceful off state when unconfigured (feature built
  conditionally, hidden at runtime).
- PENDING: first use case (inbox reply drafting? order support?
  catalogue/content help?), model/provider choice, approval policy per
  action type, pricing/metering model, data-retention and training-use
  policy, Bangla/English behaviour.

**Rust/Go optimisation**
- DECIDED: current core stays NestJS 11 + Prisma/Postgres, React admin,
  Next.js storefront, Flutter apps. No rewrite.
- RECOMMENDATION: profile first, then extract only proven hot paths as
  small services behind the existing APIs (strangler pattern) —
  candidates: webhook ingest/fan-out at lakh-orders/day scale, sync
  workers, media/image processing, realtime fan-out. Go vs Rust chosen
  per service by benchmark + operability, not by preference; each
  extraction needs measured before/after (latency, CPU, memory, cost)
  and a rollback path. Accuracy rules unchanged: ERP/stock truth,
  idempotency, tenant isolation.
- PENDING: whether/when to start, first candidate service, language
  choice, hosting/ops model, success metrics and thresholds.

## Standing rules (apply to every step)

- Branches: `main` production + `staging` work only. No feature
  branches. Stay on staging; no prod deploy without Boss order.
- CI: Build Images `runner=github` always; build only what changed.
- Gates before push: syntax/parse every changed file, backend full
  relevant Jest, admin `npm run typecheck` + `npm run build` +
  Vitest when deps allow, grep old expectations. Never bare
  `tsc --noEmit` in `apps/admin` (checks nothing), never esbuild
  syntax as proof. Do not pause after a failed build — fix it.
- Live proof before "done": tests + live staging verification +
  commit + push. Green build ≠ live; `:latest` services may not
  restart — verify Portainer task timestamps (endpoint 6 "KVM 4",
  stack `ecomate-staging` id 51; endpoint 3 / `ecomate-web` is NOT
  staging, never touch it).
- Design: minimalist/clean, compact, vibrant colour, low radius
  (4/2/6px), theme-aware logo, one language per page, searchable
  dropdowns >~5 items, config-gated features built not skipped,
  Smart UI (nothing unnecessary, nothing necessary lost).
- Orders come FROM Woo/Shopify into EcoMate, never TO them as new
  orders; EcoMate/ERP is source of truth (stock threshold five).
- Secrets never in chat/files/commits; grep credential markers
  before pushing. Auth/config in console UI, never Portainer env.
- Keep `docs/deployment-guide.md` updated in the same change when
  the deploy model changes.
