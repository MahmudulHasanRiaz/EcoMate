# EcoMate — Remaining Work Roadmap

Snapshot: **2026-12-06**. Staging head `9196eb17` (attribute-value
unique + remote-deleted recovery + Shopify variant-image identity),
plus the final web batch in §0.6 landing on top of it. Merge
staging → `main` **pending**; production deploy **OFF** (Boss order:
full cleanup first, then merge, do not deploy main/production,
continue remaining work on `staging`). **Web is the completion
track; Flutter is held last** (§5) until the web surface is clear
and Boss orders it.

Read with: `docs/architecture-governance.md` (whole-project organised
structure — binding on every agent/developer),
`docs/tenant-admin-redesign-spec.md`,
`docs/local-agent-prompt.md`, `docs/deployment-guide.md`.
Update this file in the same change whenever state below changes.

## Order of work

### 0. Tenant admin redesign (FIRST — Boss, 2026-12-04)

Console-like sidebar + overall look; Sales Channels optimisation
pattern; page-by-page gaps noted in the spec's gap log (inner-page
fixes may follow later). Full requirements/do-nots:
`docs/tenant-admin-redesign-spec.md`. **Status 2026-12-04: implemented on
staging and the gap log closed** — sidebar accordion keeps the group
holding the current page open (spec §4), active item revealed on load,
console-style section labels + hairline dividers, no truncation in the top
switcher/account footer, header at the console's 48px. Inner-page gap log
(`docs/tenant-admin-gap-log.md`) fixed in priority order the same day:
4×P1, 28×P2, 15×P3 + one added row. Four sub-items were left open; the
backend/platform round (§0.1, same day) closed two — expenses filters
(the API already supported them; console wired, EXPLAIN-proven) and
notifications-settings delete — leaving two decisions: shipments dialog
status options and chats demo deletion. Admin gates green (typecheck /
Vitest 2085/2085 / build). Muse review + redeploy + live re-audit
pending.

### 0.1 Backend/platform round — four MUST fixes (2026-12-04)

Committed on `staging` with regression tests. Contracts below are
additive; no route, permission or API shape was removed or renamed.

1. **Custom-domain add-on entitlement (fixed).** Root cause: the
   platform's custom-domain gate read PLAN features alone while the
   registry unioned plan + active add-ons + feature unlocks — so an
   add-on shown as "Attached" 403'd the very domain it grants. Fix: one
   shared union (`apps/platform-api/src/features/effective-features.ts`)
   used by both the registry payload and the gate. Attach results now
   carry `effectiveAt` (`immediate` | `next_period`), `effectiveFrom`
   (the row's real start) and `noInvoiceReason` (`trial` |
   `zero_price` | `no_remaining_period` | `next_period`); the console
   derives its notice from the RESULT, never from invoice presence, so
   an immediate attach always reads "active now".
2. **Scheduled add-on detach (fixed).** A next-period attach is a real
   row with a future `startedAt`; the old `startedAt <= now` gate 404'd
   "not attached" while the list showed it. Detach now cancels it
   (`endedAt = startedAt`, zero-length window, audited
   `tenant.addon.detach.scheduled`) and `GET …/add-ons` exposes
   `state: ACTIVE | SCHEDULED | ENDED` (console button: "Cancel
   scheduled"). List and detach now agree.
3. **Impersonation host (fixed).** Root cause: auth-service defaulted
   `AUTH_TENANT_PRIMARY_DOMAIN` to a hardcoded `faah.net`, dropping the
   staging segment → NXDOMAIN. The handoff host is now built from the
   LIVE platform domain config in the tenant-registry snapshot
   (`domains.primaryDomain` → `<slug>.staging.faah.net`); env is only
   the fallback, and with neither configured the issue endpoint answers
   `503 tenant_primary_domain_unconfigured` BEFORE writing a handoff row
   (no token for an unusable URL). Consume + social strict proofs use
   the same base. **Staging env:** set
   `AUTH_TENANT_PRIMARY_DOMAIN=staging.faah.net` for the
   registry-unavailable fallback (companion files updated); the
   registry-first rule makes the fix work without it.
4. **Alias redirect (fixed).** `aliasRedirectTarget` kept the internal
   hop (http + `:3000` behind Caddy) whenever NODE_ENV was not
   "production", so an alias 301'd to `https://<canonical>:3000` → TLS
   error. Public redirects are now always canonical `https://<host>`
   with no port (loopback dev/E2E exempt). Code only — no DNS record
   touched; existing single-tenant DNS on `ecomate.bd` untouched.

Verification (2026-12-04, this tree): platform-api `nest build` clean +
Jest 1899/1899 (136 suites) — re-verified from a clean `npm ci`
checkout after the CI #151 build fix (`345637e6` + its follow-up); admin
typecheck + Vitest 2085/2085 (229 files) + build;
platform-admin typecheck + 232/232 + build; storefront 858/858 (113
files); auth-service typecheck + 170/170 (local Postgres). Backend
source untouched — its full suite on this tree was 8314/8314 (589
suites). Live staging proof is Muse's redeploy + the §1 checks.

### 0.2 Next code round — CommandCode (Boss, 2026-12-04)

Local agent: **CommandCode** on Boss's Mac (use its limit before it
expires). Work only on `staging`; never `main`, never a new branch,
never deploy production. Read `docs/local-agent-prompt.md`,
`docs/architecture-governance.md` (§10/§11) and this roadmap fully.
Order below is mandatory; finish each item fully before the next.
Local tested, errorless push only (gates at the end).

1. **Shipments dialog contract fix.** Backend shipment statuses are
   `pending | shipped | delivered | cancelled` with enforced
   transitions; the admin dialog offers `in_transit`/`returned`
   (400), omits `shipped`/`cancelled`, and resubmits unchanged status
   (same-status 400), so editing a shipment fails today. Fix the
   contract, not just labels: API returns `allowedTransitions` per
   shipment (additive field, tenant-scoped, derived from the same
   transition table the service enforces — one source of truth);
   admin renders `[current, ...allowedTransitions]` with friendly
   labels; update payload **omits `status` when unchanged**; create
   flow unchanged. Regression tests: backend allowed-transitions per
   status + invalid transition still rejected; admin dialog options
   per status + unchanged-status edit submits no status. No route,
   permission or existing field removed/renamed.
2. **Compose auth fallback default.** `docker-compose.yml` (and
   `portainer/portainer-stack.json` if it carries the default) still
   defaults `AUTH_TENANT_PRIMARY_DOMAIN` to `faah.net`; registry-first
   resolution is the truth and an unset fallback must yield the safe
   `503 tenant_primary_domain_unconfigured`, never a wrong host.
   Change the compose default to **empty**
   (`${AUTH_TENANT_PRIMARY_DOMAIN:-}`), keep the staging stack-env
   override note (`staging.faah.net`) in deployment guide/.env
   examples, and add/adjust a config test or static guard proving no
   hardcoded `faah.net` default remains in code or compose.
3. **Capacitor / mobile / PWA final reference sweep** (§2 closure).
   Sweep the whole repo for `capacitor`, `mobile-builder`,
   `mobile-download`, `mobile_distribution`, `MobileBuild`,
   `mobile_builder`, and non-storefront service-worker/manifest/
   install code. Remove dead references only; **preserve storefront
   PWA and Flutter app downloads** (`/download`, downloads-sync).
   Report the sweep terms + remaining hits with justification for
   every survivor (history/migration/docs mentions may stay if
   truthful). If a hit is live code, remove or wire it correctly —
   never leave a dead route/permission/catalogue entry.
4. **Notifications delete-confirm regression test.** The confirm
   dialog + onError shipped in §0.1 but live staging had no settings
   rows to prove it. Add an admin test: trash opens ConfirmDialog
   naming type + channel, cancel deletes nothing, confirm calls the
   delete mutation, failure toasts. No behaviour change beyond the
   test unless the test exposes a defect — then fix it.
5. **Custom-domain DNS checker negative-cache fix (live bug,
   2026-12-04 22:53 +06) — DONE (2026-12-04/05, staging).** Root cause:
   OS resolver negative-cached the pre-creation NXDOMAIN/NODATA answer
   (SOA-minimum ~30 min) so correct public records still read "not
   found". Fix (kept/audited this round): standard CNAME+TXT verification
   (exact TXT token at `_ecomate-verify.<host>`, exact normalised CNAME
   target at apex; BOTH required — no faked pass) with cache-busting
   lookups via fresh public resolvers (`CUSTOM_DOMAIN_DNS_SERVERS`,
   default 1.1.1.1/8.8.8.8) then the zone's authoritative nameservers on
   a negative (authoritative answer defeats the negative cache). Bounded
   retries (resolver-error only, 2s timeout, 2 tries, NS fan-out capped),
   poller pacing unchanged. Result class + answering source logged;
   TXT token value never logged. UI distinguishes "not seen yet —
   rechecking" / lookup-failed-retryable / hard mismatch. DI crash-loop
   regression (bare resolver-factory ctor param) fixed (`@Optional()`,
   a7cae196) and guarded by a DomainsModule DI spec + a FULL
   `AppModule` boot/DI smoke gate (`src/__tests__/app-module.boot.spec.ts`)
   that compiles the whole Nest graph (the real boot path) with pollers
   disabled/infra mocked. Regressions: negative-then-positive verifies
   without TTL wait; wrong target/token rejected; resolver error stays
   retryable (never verified). Local gates: platform-api typecheck +
   build + Jest **1916/1916 (139 suites)** incl. boot smoke. Live
   recheck vs real Cloudflare DNS remains a Muse redeploy+live-verify item.
6. **Desktop Packing foundation** (§5 first step) — only if 1–5 are
   green. Per multi-app decisions: `apps/packing` one codebase,
   module/package/permission gating enforced in UI **and** backend,
   desktop rail/sidebar at wide widths (bottom nav mobile only),
   master-detail Queue + order page, keyboard shortcuts, USB
   keyboard-wedge scanner capture, printer paths documented honestly
   (BLE/network now; USB/system spooler if implemented, iOS BLE/MFi
   limit in help). Accuracy over server savings; tenant-switch state
   reset; no courier booking in Packing. Scope this round to the
   foundation + desktop shell; do not half-build Order Management
   or POS.

**Chats demo — DELETED (Boss decision, 2026-12-05).** Boss approved
deleting the unreferenced `features/chats/` demo; it was verified
unreferenced (no route/import/test references — the `/op/chats` route
is an independent truthful placeholder, preserved) and removed. The
placeholder stays until the Unified Inbox Workplace (§7) ships.

**§0.2 round status (2026-12-04/05, CommandCode — all six items
implemented; Muse to review, redeploy staging, live-verify):**

1. **Shipments contract — DONE.** `allowedTransitions` derived from
   the SAME `ALLOWED_TRANSITIONS` table the service enforces
   (`getAllowedTransitions()` in `shipment.dto.ts`), returned
   additively by list + by-order + update responses (unknown/legacy
   statuses → `[]`). Admin dialog renders `[current, ...allowed]`
   with labels, builds the payload omitting `status` when unchanged;
   create flow unchanged; no route/permission/field touched. The
   dead `in_transit`/`returned` options and label entries are gone.
   Tests: backend `shipment.service.spec.ts` (12: transition table,
   400 on invalid + same-status, allowedTransitions per response,
   create path) + admin `shipments-edit-dialog.test.tsx` (5: options
   per status, unchanged-status submits no `status`, changed status
   submits it).
2. **Compose auth fallback — DONE.** `docker-compose.yml`,
   `portainer-stack.json`, both `.env.example`s and the auth-service
   README snippet now default `AUTH_TENANT_PRIMARY_DOMAIN` EMPTY;
   staging override note (`staging.faah.net`) kept. Guard test
   `auth-service/tests/auth-tenant-primary-domain-default.test.ts`
   (6 cases: unset env → `''`, compose/portainer/env-example
   declarations all empty, config assignment free of faah.net) +
   the existing 503 `tenant_primary_domain_unconfigured` behaviour
   test.
3. **Capacitor/mobile/PWA sweep — DONE** (survivors + justification
   recorded in §2 above). Live fix: the storefront PWA had been
   silently killed by the removed `mobile_distribution` gate — PWA is
   now unconditional for every tenant; storefront tests + build green.
4. **Notifications delete-confirm regression — DONE.** Admin test
   (4 cases: dialog names type + channel, cancel deletes nothing,
   confirm calls the delete mutation, failure toasts). No behaviour
   change needed — the §0.1 implementation held.
5. **Custom-domain DNS checker — DONE.** New
   `DnsLookupService`: fresh explicit-server resolvers
   (`CUSTOM_DOMAIN_DNS_SERVERS`, default 1.1.1.1/8.8.8.8) first, the
   zone's AUTHORITATIVE nameservers on any negative answer (defeats
   the OS resolver's ~30 min negative cache — the live bug); bounded
   retries (1 in-call retry on resolver errors only, NS fan-out ≤ 2,
   2s timeouts; poller pacing unchanged); lookups classified
   found/not-found/resolver-error with answering source, logged
   WITHOUT the TXT token; verify() comparison (exact CNAME target,
   exact TXT token) unchanged at that time — no faked passes.
   (Superseded for apex/proxied hosts by §0.5: A/AAAA or signed HTTP
   probe can prove traffic; TXT ownership remains exact.) Recheck responses
   add `result`/`source` per check (TXT stays value-less); tenant
   admin recheck panel + summary now distinguish "not seen yet —
   rechecking" (with last-checked time) from "lookup failed on our
   side — no change needed" from hard mismatches (wrong CNAME target
   / wrong TXT value). Tests: `dns-lookup.service.spec.ts` (12:
   negative-then-positive verifies without waiting the TTL, dual
   clean not-found, resolver-error stays retryable, bounds, env
   servers), domains.service.spec reworked + 3 new cases (46 total in
   the domains suites), admin lib tests for the four honest states.
6. **Desktop Packing foundation — DONE.** apps/packing: two shells
   from one registry — bottom nav < 900px (unchanged, mobile),
   NavigationRail ≥ 900px built from the SAME sections; desktop Queue
   = master-detail (list pane + embedded `OrderPage` detail pane with
   the same leave-veto + best-effort lock release on teardown;
   `QueuePage(openInPane)`); `Ctrl/Cmd+1..9` section shortcuts; USB
   keyboard-wedge capture (`WedgeScanListener` — admin's 200ms-buffer
   algorithm as a global handler, guarded against text fields and
   pushed routes) wired on Queue + Order pages; honest printer paths
   in Help (desktop network TCP only — USB/system spooler NOT built;
   iOS BLE/MFi limit unchanged). No courier booking; module/package/
   permission gating enforced in UI (registry) AND backend
   (`admin_packing` feature + permissions) — unchanged. Documented in
   packing ARCHITECTURE.md §5.1b. Flutter analyze clean + 220 tests
   green (5 new shell/wedge tests). Order Management and POS NOT
   started (placeholder pages unchanged).

**Gates this round (local, staging worktree):** backend Jest
**8330/8330** (590 suites, CI-parity unit gate — the 3 DB-requiring
suites [2× marketing integration, tenant-runtime-isolation] are
excluded by CI by design and fail-fast locally without a Postgres
DSN) + `nest build` clean; platform-api typecheck + `nest build`
clean, Jest **1914/1914** (137 suites); admin typecheck + build
clean, Vitest **2098/2098** (231 files); storefront tsc clean, Vitest
**858/858** (113 files), `next build` success; auth-service tests
**176/176** + typecheck clean; packing `flutter analyze` clean +
**220/220** tests. One pre-existing time-of-day flake fixed
(admin `daysUntil` test built "now ± 2h" and failed when run within
2h of local midnight — test now builds same-calendar-day instants;
no behaviour change). Chats demo was left untouched in this round;
Boss approved its deletion on 2026-12-05 and it has since been
removed (see the chats note above).

**Gates (all touched apps, local, before push):** targeted tests
first, then full gates — backend Jest, platform-api
`npm run typecheck`/`nest build` + Jest (never Jest alone), admin
typecheck + Vitest + build, platform-admin/storefront/auth-service
gates if touched, Flutter `analyze` + `test` for `apps/packing`.
Fix every red failure and re-run; do not push red or unverified
work without an explicit report. Grep credential markers and old
expectations. Update docs/roadmap/gap log in the same commit.
Report: per-item root cause/fix, contracts touched, sweep survivors,
exact commands with exact results, unverified items. Muse reviews,
redeploys staging and live-verifies afterwards (incl. custom-domain
tests with indexing OFF).

### 0.3 Security-audit + live tenant-admin defect round (2026-12-05)

Local agent round on `staging` (never `main`), from the Boss brief:
fix the red Build Images security job properly, the reported live
tenant-admin defects, and the login reload branding/theme flash — with
full affected gates, docs in the same commit.

**1. Build Images #155 `npm audit` (GHSA-c6wh-w8c3-cv3g) — fixed by
override, NOT by an audit exception.** Run #155 failed the
`security-scan` job at the audit step (everything else green; OSV +
gitleaks never ran because the job stopped there). Five findings, one
chain: `exceljs 4.4.0 → archiver 5.3.2 → archiver-utils 2.1.0/3.0.4 →
glob 7.2.3` and `zip-stream 4.1.1 → archiver-utils → glob 7.2.3`
(absolute `ignore` pattern bypassed when `root`/`cwd` contains braces;
every glob ≤ 14.0.5 is affected). No upstream fix exists in the chain:
archiver 5/7 pin glob ^7/^10 (still affected) and archiver 8 drops
archiver-utils but is ESM-only, which exceljs' CJS
`require('archiver')` cannot load. Fix: `overrides["archiver-utils"].glob
= "14.0.6"` (the same fixed release the repo already pins for jest /
rimraf / @fastify/static), plus the two stale nested lockfile entries
(`node_modules/archiver-utils/node_modules/glob`,
`node_modules/zip-stream/node_modules/glob`) removed — with the override
in place `npm install` reproduces exactly that state (verified), and
`npm ls glob` now resolves 14.0.6 for every archiver-utils copy.
Runtime-safety evidence (recorded, not assumed): glob 14 still exports
the legacy `glob.sync(pattern, options)` API archiver-utils calls;
`glob.sync` with an `ignore` list honours it even with braces in the
path (the advisory's exact case); `archiver.directory()` (the only
in-tree consumer path) and exceljs' archiver-backed streaming writer
both still produce valid archives; and EcoMate's own exceljs paths
(`xlsx.writeBuffer()` / `xlsx.load()`) are jszip-backed — `file.expand`,
the only `glob.sync` caller, is not reachable from anything the app
does. `node scripts/npm-audit-filter.mjs` → `no high+ findings. PASS.`
(no new exception was added, so a reintroduced vulnerable glob fails the
gate again — the reasoning is recorded in the script header).

**2. Reported live tenant-admin defects — all fixed with tests** (row by
row in `docs/tenant-admin-gap-log.md` §C): Landing Pages duplicate
heading; dashboard KPI strip collapsing to an empty row when the server
returns an empty status catalogue; "Unknown" activity-log customer names
(now the order snapshot, via the shared `orderRecipientRawName()`);
duplicate Low Stock (System Alerts no longer repeats the dedicated
widget's summary, nor its API call); Purge-cache overlap (the floating
corner button is now portalled into the header's actions slot through
the shared `useHeaderSlot()`); Sales Channels count mismatches
(loading-skeleton instead of transient zeros, one
`invalidateChannelCounts()` for every channel mutation, active-only
terminal counts everywhere, consistent open-issue windowing); the
duplicated theme toggle (the Settings Appearance card now drives the
shared `ThemeProvider`); sidebar/footer clipping at short viewports
(column scrolls); the store modal's chip-vs-table order count
(`SyncChips` takes the table's own population); duplicate sync-failure
rows; the empty store Activity tab (now backed by sync-run history);
and dark-mode contrast (light-only palette classes converted to the
repo's theme-aware `*-soft`/`*-ink` tokens; all four invalid Tailwind
palette steps removed app-wide).

**3. Login reload branding/theme flash — eliminated.** Previously the
first paint was the default brand + light theme and then swapped. Now:
the `index.html` boot script puts the stored theme class on `<html>` and
exposes the cached tenant accent to the boot skeleton (which is itself
branded via `var(--brand-accent)`), `main.tsx` applies
`brandAccentVars()` from the cache before React renders, and
`usePublicBranding()` is seeded from the same cache (`initialData`,
marked stale so the fresh value still arrives). One implementation of
the colour maths (`brandAccentVars`), with a test asserting the boot
script never hardcodes derived tones and reads the same cookie/cache
keys. `ThemeProvider` now applies the class in `useLayoutEffect`.

**Unverified in this round (honest list):** no live staging browser
pass was run (the defects were verified by code + unit/browser-Runner
tests, not on `features-test-store`); CI's OSV + gitleaks steps have not
been re-executed since they were skipped in #155 — the audit step that
failed is green locally; Portainer task timestamps / `:latest` restarts
are Muse's redeploy step.

### 0.4 P0 cross-tenant shell gate + re-audit defects (2026-12-05 night)

Boss live-proved Google OAuth on panjabiclub.com/admin works, and that the
same Features-owner account on zammam.com/admin incorrectly opened the
Canary dashboard shell (menus mostly hidden, KPIs denied). Fixed in code:
AuthenticatedLayout now requires verified GET /auth/me membership for the
host before rendering shell/data (clear no-access screen otherwise),
covering OAuth/email-code/password/direct URLs; email-code send errors
are visible; KPI row fills, date label unclipped, Low Stock deduped,
duplicate sidebar toggle removed, Website/Sync spacing, dark contrast.
Details: docs/tenant-admin-gap-log.md §D. Deploy + live re-verify pending.

### 0.5 Custom-domain main host + redirect aliases (Boss, 2026-12-06)

Tenant chooses one verified main host (root, www, or any subdomain;
root/subdomain-only allowed, no forced root↔www pairing). Other hosts
redirect only as explicitly added + verified aliases: Caddy 308,
path+query preserved, incl. /admin; /api never redirected. Normal/default
setup is a subdomain (www/shop/etc.) with exactly one CNAME + one TXT and
no extra DNS record; EcoMate handles routing/TLS/canonical/PWA after that.
Root/apex A/AAAA—or ALIAS/ANAME/CNAME flattening where supported—is only
an optional alternative for tenants who explicitly want root.
Cloudflare-proxied hosts verify by TXT + signed HTTP probe
(Flexible/Full during cert issuance → Full (Strict) after), never by
visible origin records. Procedure: deployment-guide §3.4. Status:
implemented on staging, NOT live-proven yet — tick only after staging
proof of: root→www, www→root, subdomain-only (root untouched),
root-only, alias `/`, a product path and `/admin/...` with query,
proxied Flexible/Full → Full (Strict), DNS-only, unverified alias gets
no redirect/cert, main host no loop. Test tenants after deploy:
configure panjabiclub.com → www.panjabiclub.com and
zammam.com → www.zammam.com (console edge IPs first, then DNS).

### 0.6 Final web batch (2026-12-06, on `9196eb17`)

- **Dead dependencies removed** (re-verified against staging code,
  not the stale mirror): 30 declarations proven unimported removed
  across root/admin/backend/auth-service/platform-api/landing/pos/
  storefront; `vite-plugin-compression` moved root → admin (its only
  consumer); missing declarations added where imports were proven
  (admin `@testing-library/react` + `@tanstack/router-core`, backend
  `express` + `@jest/globals`, auth-service `@better-auth/core` +
  `@better-auth/utils`). Kept deliberately: `fast-uri`/`js-yaml`
  exact pins and `@tiptap/extension-youtube` (Boss decisions still
  open, §6); platform-api `@nestjs/testing` and pos
  `@testing-library/react` are **used on staging** (newer specs) and
  stay. Lockfile regenerated coherently (no unrelated version bumps).
- **Console OAuth:** per-provider **Clear credentials** (Google/
  GitHub/Facebook, matching Shopify), **Env override active** badge
  when a complete `AUTH_<provider>_ID/_SECRET` pair wins over the
  stored credentials, and the stale "restart the auth service" copy
  removed — the auth-service refresher applies saved changes
  automatically.
- **SMS gateway:** Automas endpoint is **required** copy (panel-copied,
  never guessed) and validated as **https on a public host** at save
  time and at send time (env path included); **env-override
  indicator** lists overridden fields by name; empty-string `SMS_*`
  env vars no longer shadow the stored console setting.
- **Landing:** self-canonical `alternates.canonical` per route on
  the console-managed origin; the `NEXT_PUBLIC_PRIMARY_DOMAIN`
  fallback host is validated (bare public hostname only) before it
  can reach canonical/tenant links.
- **Purge Cache:** desktop reversed-D edge tab + mobile account-widget
  entry shipped (`889b8b72`); eligible roles only, same confirm/
  result flow. Live re-verification rides the next deploy (§1).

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

Round 0.1 live re-checks (after redeploy): console Impersonate must open
`https://features-test-store.staging.faah.net/api/better-auth/…` (never
bare `faah.net`); attaching the custom-domain add-on "Immediately" must
grant `custom_domain` at once (domain add succeeds without a plan save)
and the console must say "active now"; a next-period attach must show
its real start date and be cancellable ("Cancel scheduled"); and
`features-test-store.staging.ecomate.bd` must 301 to
`https://features-test-store.staging.faah.net/<path>` with no port.

### 2. Capacitor / dead-code sweep verification

Already done on staging (2026-12-04): `apps/capacitor` deleted,
`.github/workflows/build-mobile.yml` deleted, backend
`mobile-builder`/`mobile-download` unwired, `MobileBuild` model +
`mobile_builder` permission + `mobile_distribution*` catalogue entries
removed (additive migrations, history/invoices untouched), admin
Mobile App settings removed, admin+POS service worker/manifest/install
removed with old-SW unregister, Capacitor/PWA deps removed.
Storefront PWA preserved; footer app links only tenant-configured
Play/App Store URLs. Dead-dependency removal is separate (see §6).

**Final reference sweep — DONE (2026-12-04, CommandCode round, §0.2
item 3).** Terms: `capacitor`, `mobile-builder`, `mobile-download`,
`mobile_distribution`, `mobile_builder`, `MobileBuild`, plus
service-worker/manifest/install code outside the storefront PWA.
Live-code fixes shipped: the storefront manifest/layout still gated
the installable PWA on the deleted `mobile_distribution` feature —
that gate could never be true again (PWA silently dead for every
tenant); the PWA is now unconditional (standalone manifest + icons +
apple meta + SW registration + install-prompt capture) per "storefront
PWA stays". `.env.example` mobile-builder comment dropped; admin
nginx sw.js/registerSW.js blocks re-commented as the retirement path
(404 + no-store so stale workers unregister; index.html no-cache
unchanged); client-onboarding-runbook banner now flags the Mobile
Builder phases as doubly obsolete. **Survivors, each justified:**
backend/platform-api migrations (`MobileBuild` table + `mobile_
distribution*` feature rows) — immutable history, drop migrations
exist; docs history (phase-8 progress, muse audit, superpowers plans,
this roadmap, tenant-admin-redesign-spec do-not list,
local-agent-prompt, deployment-guide workflow note); admin/POS
`sw-cleanup` modules — purposeful PWA-removal uninstallers, wired in
`main.tsx`; storefront `FooterAppLinks`/`Footer.test` comments +
negative assertion — truthful regression guard for the removed
fallback; google-product-taxonomy "Capacitors" — electronics
category data, unrelated. Storefront PWA files (`sw.js`, dynamic
manifest) and Flutter downloads (landing `/download`, compose
`downloads-sync`) verified intact.

### 3. Pre-merge safety check

Verify no workflow auto-deploys production on push to `main`
(check every `.github/workflows/*` trigger + deploy jobs).
**PASS 2026-12-05:** no workflow auto-deploys production on push to
`main`. Re-verify if any workflow changes before the merge.

### 4. Merge staging → main (no production deploy)

Merge commit preserving history if available. Do not delete
`staging`. **Do not deploy main/production.** Continue all remaining
work on `staging` after the merge. Production readiness is **not**
established: no proven prod build path/server setup; prod
DNS/TLS/OAuth/SMS/Turnstile unproven. Never touch existing
single-tenant DNS on `ecomate.bd`; only create new records.

### 5. Flutter apps — HELD LAST (after web completion)

Flutter work is **held until the web surface is complete/clear and
Boss orders it** — do not start or resume Flutter rounds ahead of
the web track. When released, build order is: Foundation (multi-app
builds + permission system) → **Desktop Packing** → **Order
Management** → **POS last**.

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
- Dead dependencies: **DONE 2026-12-06** (§0.6) except the two Boss
  decisions deliberately left in place: pins `fast-uri` 3.1.9 /
  `js-yaml` 5.4.2 — deliberate version-forcing? and
  `@tiptap/extension-youtube` keep/drop?
- COD-row backend `deriveOrderDue` fix: queued, needs explicit Boss
  approval, separate commit. Silence is not approval.
- SMS (**external blockers**): BulkSMSBD + Automas accounts/keys;
  Automas send/balance endpoint from support (never guess);
  UmmahHostBD API docs; MiMSMS whitelist approval follow-up
  (whitelist IP + staging host saved, provider approval pending;
  API key still to enter in staging SMS config).
- OAuth: GitHub/Facebook apps not created yet. One central redirect
  only (staging `auth.staging.em.commercians.com`, production
  `auth.em.commercians.com`); platform-level config default for all
  tenants; per-tenant custom OAuth is a future plan-gated feature.
- Shopify rotated-token persistence — **DONE (2026-12-05, staging, this round).**
  `ShopifyProvider.refreshOAuthToken()` now invokes a credential writer
  (wired by `StoresService.onModuleInit`) that merges the rotated
  `{oauthAccessToken, oauthRefreshToken?, oauthAccessTokenExpiresAt}`
  into the latest decrypted store credential payload and appends a NEW
  encrypted `StoreCredential` row (AES-256-GCM, append-only, newest-wins;
  existing merge/write path; no migration). Restart survival proven:
  a fresh provider built from the persisted pair force-refreshes with the
  ROTATED refresh token (never the superseded original) after a 401.
  Persistence failure is logged and never fails the customer call (the
  in-memory pair carries the request). Regression: provider + service
  specs (14/14) covering writer invocation, encrypted merge, non-Shopify
  no-op, writer-failure safety, restart survival, no-writer back-compat.
- Per-app Flutter icons (all share EcoMate mark today); Android
  release keystore/signing (debug signing ⇒ Play Protect friction);
  store listings later.
- Terminal live Online/queue becomes real when POS app sends
  heartbeats (endpoint/UI already shipped).
- Auth-service OAuth boot fragility — **DONE (2026-12-05, staging, this
  round).** Boot resolves platform OAuth settings with bounded
  retry/backoff (configurable attempts/base delay; default 5 / 500ms;
  never hangs boot — falls back to last-good/env on exhaustion) and a
  background refresher force-refetches + REBUILDS/swaps the Better Auth
  instance when resolved creds change (BA memoizes context, so rebuild is
  required). Convergence proven without restart (boot before platform-api
  → platform arrives → refresher tick → sign-in/social returns provider
  URL with stored client id). `/sign-in/social` JSON-API error bodies are
  hardened (empty/non-JSON >=400 rewritten to the crash-guard JSON; valid
  JSON/redirects untouched). Central social-start + 2FA pages parse
  defensively and show friendly errors (never raw SyntaxError). Regressions:
  loader retry/force (9), response hardening (6), page scripts (9),
  convergence e2e (1); auth-service full **196/196 pass** + typecheck clean.
- Boss retests pending: console Google + email-OTP login; APK install
  + OTP login → Canary, Change email, keyboard, app Google login;
  Canary Impersonate test.

### 7. Future architecture — Unified Inbox, agentic AI, Rust/Go (DECIDED 2026-12-04)

Boss decisions below are final direction, not discussion placeholders.
Implementation sequence still follows the order above unless Boss
reorders it. Labels distinguish decided scope from architecture choices
that must be proven during implementation.

**Unified Inbox V1 — admin Workplace first**
- **Foundation slice status (2026-12-06, backend):** `admin_unified_inbox`
  feature key registered as a separate private add-on (excluded from
  trial v1; placeholder price, console-configurable), `inbox`
  permission module (CRUD + assign + manage-channels), Prisma models +
  RLS migration for channel connections / conversations / messages /
  tags / saved replies / auto-reply rules, and the `inbox` API
  (overview, channels, website-chat enable/disable, conversations with
  cursor pagination, thread + exact-match customer order summary,
  assign/status, replies/notes, tags, saved-reply + auto-reply CRUD,
  staff candidates/performance). Honest states only: external channels
  report NOT_CONFIGURED with OAuth pending (no platform OAuth wired
  yet), outbound replies on disconnected channels 409, external
  replies record QUEUED until provider sending exists, website chat
  is the one real toggle. Still pending: platform OAuth connect flows,
  provider webhook ingestion + sending, realtime, storefront website
  chat widget, admin Workplace UI, live verification.
- **Inbox state update (2026-12-06):** Website Live Chat is
  live-proven on staging; the other channels remain honestly
  **not configured** until their platform apps/OAuth are connected
  (external blocker, §6). Multi-account is the model — a tenant may
  connect **multiple accounts per channel**, and channel/account
  management lives behind the **gear/settings** surface, not mixed
  into the conversation list. Conversation **filters** follow the
  agreed hierarchy (channel/account first, then status/assignment),
  and ops surfaces (assignment, saved replies, auto-reply rules,
  staff performance) stay inside the Workplace workspace. Do not
  claim Messenger/Instagram/WhatsApp/TikTok live until each is
  connected and live-verified per account.
- Channels are exactly **Messenger, Instagram, WhatsApp, TikTok, and
  Website chat**. **No email in V1.** The channel model must remain
  extensible for future platforms without redesigning conversations,
  customers, assignments, or analytics.
- Connection is platform-app **OAuth one-click** by default: tenant clicks
  Connect and authorizes through the provider, with the fewest possible
  links/steps. Tenant BYO app/credentials are a later advanced option,
  never the primary flow. Provider credentials/tokens are encrypted,
  never shown back, and configured through product UI—not Portainer env.
- Build a full production-ready **Unified Inbox Workplace inside tenant
  admin first**. This is the core UI. Its API/realtime/backend contracts
  must be reusable unchanged by a later **EcoMate Inbox Flutter app**
  (mobile + desktop, within the multi-app model); do not create a second
  inbox backend or divergent feature set for Flutter.
- UX target: chat and chat management like Meta Business Suite, but
  materially easier, faster, and more effective. Conversation list/thread,
  unread/awaiting/problem state readable from the list, assignment,
  tags, internal notes, saved replies, search/filter/sort, and truthful
  status/counts are core.
- **Saved replies** are tenant-created or tenant-selected templates staff
  choose manually. **Auto-reply** may send only replies/rules the tenant
  explicitly configured, customized, and enabled. EcoMate-provided
  templates/suggestions never auto-send without tenant choice/setting.
  There is **no AI reply/suggestion in V1**.
- Customer context is ERP-connected, not a standalone chat silo: profile,
  phone, tags/notes, order summary and ratios (total, current states,
  delivered, returned/cancelled/failed), plus **View history** opening the
  full order list with each order's state. Product, stock, price, order,
  payment, courier, and customer data come from EcoMate ERP truth.
- Identity matching: exact/confirmed phone or platform identity may
  auto-match one customer profile across channels; uncertain matches
  require staff confirmation. Never merge customers on a guess.
- Staff and conversation performance are **core V1**, not an afterthought:
  first response, response time, waiting/age, assignment/takeover,
  resolved/conversion outcomes, per-staff and per-conversation reports,
  and management views that make coaching/action possible. Future AI
  performance is reported separately from human staff analytics.
- Include the good AiPraktor-class capabilities, integrated with EcoMate
  ERP rather than copied as a standalone product: Facebook comment reply
  and comment-to-inbox flow, image understanding/product matching, voice
  note understanding/transcription, guided product discovery/cards,
  follow-up/reminders within provider rules, chat order creation and
  receipt, courier updates/tracking, review requests, human handover with
  reason/notification/takeover/return-to-automation controls, lead
  pipeline, broadcasts within provider policy, service bookings,
  knowledge base, analytics, and agent training/configuration with test
  preview, publish control, versioning, and rollback where applicable.
  V1 items that depend on AI must have their data/API/UI foundations ready
  without pretending AI is live before V2.
- Reject competitor weaknesses: especially **unofficial WhatsApp QR /
  linked-device connection** and its ban/policy risk. Use official,
  supportable provider routes and obey messaging windows/policy. Do not
  claim a channel is connected/healthy when provider state or issues say
  otherwise.

**Agentic AI V2 — LangGraph**
- V2 adds the agentic flow on top of V1; V1 architecture, events, tools,
  permissions, audit, customer/order context, and handover state must be
  **100% ready** for it.
- Use **LangGraph** for stateful multi-step agent flow (LangChain may be
  used for supporting integrations, but graph/state control is LangGraph).
- Tenant-selectable modes: **Suggest only**, **Auto-reply**, and
  **Auto order with human approval**. AI may converse, show products,
  answer from ERP/knowledge truth, collect order details, and prepare or
  create orders only within the selected mode and guardrails.
- Never invent price/stock/policy. Uncertain, complaint, refund, sensitive,
  or out-of-policy cases hand over to humans with reason and context.
  Every AI action is audited; tenant isolation is absolute across prompts,
  retrieval, memory, tools, and analytics.
- AI analytics are separate from staff analytics: handled/resolved,
  conversion, handover rate/reason, response time, errors, cost, and
  approval outcomes.

**Rust/Go optimisation rule**
- NestJS with Fastify remains the main core where it is the right tool.
  For **every feature scope**, before implementation, explicitly evaluate
  whether Rust or Go would improve performance, accuracy, and/or server
  resource savings across the whole feature—not only greenfield code.
- If the benefit is real, rewrite/extract that scope in Rust or Go even
  when it is already built in NestJS. "Already done" is never a reason to
  skip the better implementation. Once a scope is taken up, finish it
  fully; do not leave it half-migrated.
- Likely candidates include webhook intake, realtime gateway/fan-out,
  rate limiting, image proxy/media processing, bulk import/transform,
  heavy search, sync workers, and ledger/aggregation computation. Final
  language/placement is chosen per scope by measured benefit,
  correctness, operability, and rollback safety. API contracts stay stable
  for admin/Flutter clients; accuracy, idempotency, tenant isolation, and
  ERP/stock truth are never traded for speed.

**Pricing**
- Unified Inbox is a separate add-on. Channel/account/staff and related
  limits are console-configurable through the pricing/feature system.
- V2 AI uses a **prepaid credit balance**: tenant recharges first, usage
  deducts from balance, low/zero balance behaviour is explicit, and every
  charge is auditable. No surprise postpaid AI bill by default.

### 8. Launch readiness — scalability proof before aggressive launch

Boss rule, 2026-12-04: 2026 market is aggressive; "launch, break,
fix" is not the plan. Full requirements:
`docs/architecture-governance.md` §10 (binding). Production launch
and every major feature launch require recorded evidence, on
production-shaped data volume, for:

- Capacity targets stated first (tenants, concurrency, req/s,
  orders/day, messages/day, webhook bursts, media) with a headroom
  multiple over expected peak.
- Queues with backpressure, bounded concurrency, retry/backoff,
  dead-letter + backlog metrics; idempotency on every retryable
  write (webhooks, payments, order ingest, messaging, AI actions).
- Caching/CDN with tenant-scoped keys, TTLs and invalidation;
  stock/price/balance/order truth never served wrong from cache.
- DB: indexes designed with queries, bounded connection pooling
  per service, online-migration discipline, written
  archival/partitioning trigger points before they are reached.
  Full DB guide (governance §11): extensions only where/when
  justified (`pgcrypto`, `pg_trgm` already baseline, `unaccent`
  with search, `pg_stat_statements` for ops, `pgvector` only for
  AI/KB V2, PostGIS only for real geo, TimescaleDB only when
  measured), tenant-first composite indexes, partial/GIN where
  they fit, `EXPLAIN (ANALYZE, BUFFERS)` proof on hot paths,
  concurrent index builds, batched idempotent backfills,
  vacuum/analyze health, scheduled unused-index + slow-query
  review.
- Tenant fairness: per-tenant rate limits/quotas/queue caps,
  console-configurable, tied to entitlements; abuse protection
  (auth/OTP/SMS burn, webhook signatures, payload limits, bots).
- Observability: structured logs/metrics/traces with tenant
  correlation, SLOs + dashboards + alerts on core journeys,
  honest health checks.
- Failure isolation: timeouts, circuit breakers, per-provider
  bulkheads, designed graceful degradation, classified errors.
- Rollout/rollback: staged rollout + feature flags for risky
  change, backward-compatible migrations, rehearsed rollback.
- Backups/DR: encrypted backups, stated RPO/RTO, timed restore
  drills, DR runbook.
- Security: least privilege, encrypted secrets, tenant-isolation
  negative tests, dependency/image scanning gates.
- Cost guardrails: per-tenant/feature cost measurement and
  anomaly alerts; prepaid caps fail closed; no unbounded
  third-party spend.
- Proof gates: load (peak × headroom), soak, burst, chaos/failure
  drills, rollback + restore rehearsal, isolation/abuse tests,
  alert firing tests, unit-cost vs pricing. Missing evidence =
  not launch-ready.

This section gates §4's production deploy decision: merge to
`main` is not launch, and no production deploy happens until
Boss orders it **and** this evidence exists.

## Standing rules (apply to every step)

- Architecture governance (`docs/architecture-governance.md`,
  Boss 2026-12-04) binds every step and every agent/developer:
  whole project stays organised, feature-first boundaries, one
  shared core, explicit contracts/versioning, tenant isolation by
  construction, future-proof + easy maintenance + scalability,
  tests/gates, docs updated in the same change. Nobody may break
  the structure to move faster.
- Scalability/launch readiness (governance §10, Boss 2026-12-04):
  capacity targets with headroom, queues/backpressure/idempotency,
  caching/CDN, DB indexes/pooling/partitioning path, tenant
  fairness/rate limits, observability/SLO/alerts, failure
  isolation, rollout/rollback, backups/DR, security/abuse, cost
  guardrails, and load/soak/burst/chaos proof gates before launch.
  "Works at test volume" is not done; missing evidence = not
  launch-ready.
- Branches: `main` production + `staging` work only. No feature
  branches. Stay on staging; no prod deploy without Boss order.
- CI: Build Images `runner=github` always; build only what changed.
- Gates before push: syntax/parse every changed file, backend full
  relevant Jest, admin `npm run typecheck` + `npm run build` +
  Vitest when deps allow, grep old expectations. Never bare
  `tsc --noEmit` in `apps/admin` (checks nothing), never esbuild
  syntax as proof. **platform-api: `npm run build` or `npm run
  typecheck` — never Jest alone** (its tsconfig sets
  `isolatedModules`, so ts-jest is transpile-only and cannot see type
  errors; CI Build Images #151 failed exactly this way at `345637e6`).
  Do not pause after a failed build — fix it.
- Live proof before "done": tests + live staging verification +
  commit + push. Green build ≠ live; `:latest` services may not
  restart — verify Portainer task timestamps (endpoint 6 "KVM 4",
  stack `ecomate-staging` id 51; endpoint 3 / `ecomate-web` is NOT
  staging, never touch it).
- Design: minimalist/clean, compact, vibrant colour, low radius
  (4/2/6px), theme-aware logo, one language per page, searchable
  dropdowns >~5 items, config-gated features built not skipped,
  Smart UI (nothing unnecessary, nothing necessary lost).
- Every feature scope gets an explicit Rust/Go evaluation; if it
  improves performance, accuracy, or server-resource use, rewrite/extract
  even existing code and finish that scope fully.
- Orders come FROM Woo/Shopify into EcoMate, never TO them as new
  orders; EcoMate/ERP is source of truth (stock threshold five).
- Secrets never in chat/files/commits; grep credential markers
  before pushing. Auth/config in console UI, never Portainer env.
- Keep `docs/deployment-guide.md` updated in the same change when
  the deploy model changes.
