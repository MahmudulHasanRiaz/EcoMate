# EcoMate Packing — Architecture (v1, packing assistants only)

**Status:** BUILD STARTED 2026-11-29 · **Branch:** `staging` · **App:** `apps/packing` (Flutter 3.50.0, Dart 3.14) · **Backend:** `apps/backend` (tenant backend — see §1.1, this corrects the plan)

**Sources:** plan `~/workspace/goals/ecomate-multi-tenant-saas-conversion/files/ecomate-packing-app-plan.md` · survey `~/workspace/ecomate-review/packing-survey.md` (branch commit `d11a632c`) · framework research `~/workspace/research_notes/kmp-flutter-react-native-2026-20261129-0506/report.md` · UI preview artifact `ecomate-packing-ui` (v3 tokens).

---

## 1. System map — where each piece lives

```
Flutter app (apps/packing)
  │ 1. sign-in / OTP / org list / set-active
  ▼
Central auth service (Better Auth 1.7.28)
  https://auth.staging.em.commercians.com   (staging)
  https://auth.em.commercians.com         (production)
  basePath /api/better-auth
  │ 2. org (tenant UUID) -> tenant host lookup
  ▼
platform-api  GET /api/public/tenants/:id/host   (NEW, public, §5)
  │ 3. packing API calls to the TENANT host
  ▼
Tenant backend (apps/backend)  https://<tenant-host>/api/packing/...
  Host -> TenantMiddleware -> AsyncLocalStorage -> per-tenant Prisma + Postgres RLS
  Tenant DB: ecomate (shared Postgres, tenantId columns) — NOT platform-api's DB
```

### 1.1 Correction to the plan — read this first

The plan says "platform-api Packing module". **That is wrong, and the build does not follow it.**
The survey proved platform-api cannot see orders: it has no tenant-DB
connection, no `Order` model, no tenant guard, no org-membership check, and its
`authorization-coverage` spec enforces **platform** roles
(`SUPERADMIN/BILLING/SUPPORT`), not tenant roles. Packing already exists
end-to-end in the **tenant backend** (`apps/backend/src/packing/` — queue,
lock, done, hold, stats, history, check) behind global tenant/auth/role/
feature guards + RLS.

So: **the Packing module is extended in `apps/backend`** (where the data and
all the guards already work). `platform-api` gets exactly **one** small new
endpoint (§5) because it owns the tenant registry. Nothing else goes into
platform-api for v1. If a reviewer expects the module in platform-api, this
section is the answer.

### 1.2 What already exists (do not rebuild)

- Backend `apps/backend/src/packing/`: `PackingService` (~700 lines),
  `PackingController` (10 routes), `HoldOrderDto`, 69 spec cases.
- Admin `apps/admin/src/features/packing/`: `api.ts`, `types.ts`,
  `packing-scan.ts` (scan routing + leak guards), `hooks.ts`,
  `HoldModal.tsx` — the behaviour to mirror.
- `Packed` status **already exists** (seeded #7, `#059669`, sortOrder 7).
  `ORDER_TRANSITIONS` already has `Confirmed → Packed` and
  `Packed → Shipping | Packing Hold`. **Do NOT create a duplicate status.**
- Order statuses are **rows** in `OrderStatus` (16 seeded, see survey §4),
  not a Prisma enum.

### 1.3 Tenancy — the mechanism (not "tenantId per call")

No API takes a `tenantId` parameter. The tenant comes from the request
**Host** (subdomain) → `TenantMiddleware` → `AsyncLocalStorage` →
per-tenant Prisma proxy (every connection carries `app.tenant_id`) →
**Postgres RLS is the final boundary**. The mobile app must therefore call
the **tenant host** with the BA session cookie; it can never just send a
`tenantId` to one central host. Org id **==** tenant UUID
(`organizationId == tenant id`).

---

## 2. Backend extensions (apps/backend/src/packing/ + 1 migration)

All new/changed backend code lives in the existing packing module unless
noted. Global guards (tenant, auth, roles, feature, subscription) apply
automatically — no per-call tenant check is written by hand.

### 2.1 New model — PackingEvent (tenant DB, migration required)

Audit trail + server-side scan state + holder identity. Follows the repo's
migration rules: additive-only migration, `tenantId` with the standard
`current_setting('app.tenant_id')` default, RLS coverage (the
`ci-guards.mjs` tenancy gate fails a model without `tenantId`).

```prisma
model PackingEvent {
  id               String   @id @default(uuid())
  tenantId         String   @default(dbgenerated("(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid"))
  orderId          String
  order            Order    @relation(fields: [orderId], references: [id], onDelete: Cascade)
  packerId         String
  packer           UserProfile @relation(fields: [packerId], references: [id])
  type             PackingEventType
  itemId           String?   // OrderItem id, for SCAN_VERIFIED
  sku              String?   // scanned value, verbatim (for mismatch forensics)
  reason           String?   // HOLD reason (one of the 6)
  notes            String?
  verificationMode String?   // 'strict_scan' | 'manual_allowed'
  createdAt        DateTime @default(now())

  @@index([tenantId, orderId, createdAt])
  @@index([tenantId, packerId, createdAt])
}

enum PackingEventType { OPENED SCAN_VERIFIED PACKED HELD LOCK_RELEASED }
```

### 2.2 New endpoint — server-side scan verify

```
POST /api/packing/queue/:id/scan
Roles: packing_assistant, admin, superadmin
Body: { "code": "<scanned value>" }          // validated DTO
```

Behaviour (mirrors admin `handleProductScan`, but enforced server-side):
- Order must be open (lock exists, owned by caller) and still
  `Confirmed`/`Packing Hold`, else 400/409 with the existing lock strings.
- Order references (`ORD-######-####`, `RTN-…`, storefront order URLs) are
  **ignored silently** (leak guard — same `ORDER_REF_RE` as
  `packing-scan.ts`), never a wrong-SKU error.
- Case-insensitive match against `item.variant.sku` only (there is **no
  barcode column** — `ProductVariant.sku` is the only matchable code).
- No match → `200 { matched: false, code }` (NOT an error — the app shows
  the wrong-SKU toast + vibration; the mismatch is still recorded as a
  `SCAN_VERIFIED` event with `matched=false`? No — mismatches are NOT
  recorded as events; only successful verifications are. Keep the event
  table to verified units.)
- Match, item already fully verified → `{ matched: true,
  alreadyComplete: true, ... }`, no new event.
- Match → record `SCAN_VERIFIED` event, return `{ matched: true, itemId,
  productName, verifiedQty, requiredQty, allVerified }`.

### 2.3 Pack (done) — server-side enforcement for the app

`POST /api/packing/queue/:id/done { verificationMode }` — existing route,
two changes:
- `verificationMode` becomes a validated DTO enum
  `@IsIn(['strict_scan', 'manual_allowed'])` (today it is an unvalidated
  free string).
- **Enforcement rule:** if ANY `SCAN_VERIFIED` events exist for this order,
  the server requires `allVerified` (computed from events: per-item verified
  qty >= ordered qty) and returns 400 `Not all items scanned` otherwise.
  If NO scan events exist (the admin legacy flow, which verifies
  client-side and never calls `/scan`), the call proceeds exactly as today
  (client attestation). This keeps the admin working unchanged while the
  app's Pack button is backed by the server.
- On success, write a `PACKED` event (with `verificationMode`) in the same
  transaction as the status change + lock delete.

### 2.4 Hold — record the holder (My Hold = only mine)

`POST /api/packing/queue/:id/hold { reason, notes? }` — existing route,
one addition: write a `HELD` event `{ reason, notes, packerId }` in the
same transaction. The holder is then a fact, not an inference:
- **My Hold query** (new `GET /api/packing/history?packerId=me` behaviour,
  §2.5): an order in `Packing Hold` belongs to "my hold" iff the latest
  `HELD` event for it has `packerId = me`. Do NOT use `assignedToId` for
  this — `markHold` never sets it and must not start (assignment is a
  separate feature).
- Existing `getHistory` keeps filtering `assignedToId` for the admin view;
  the app's history path uses the event-based rule above.

### 2.5 History — let the packer see their own

`GET /api/packing/history?packerId=` — today `@Roles('admin',
'superadmin')`, so a `packing_assistant` gets 403. Change:
- Allow `packing_assistant`. When the caller is a `packing_assistant`,
  **force `packerId = caller`** (ignore any query value) — a packer can
  never read another packer's history. `packerId=me` is accepted as an
  alias for self.
- Result shape unchanged (`{id, displayId, statusName, statusColor,
  packerName, updatedAt}`, `take: 50`, `updatedAt desc`). For the app,
  `Packed` entries come from `PACKED` events by me (or `assignedToId =
  me`, kept for the admin's existing semantics) and `Packing Hold` entries
  from the latest-`HELD`-event rule in §2.4.

### 2.6 Sticker / print data

No packing endpoint returns sticker data today (`markDone` returns only
`{success, orderId}`); the admin prints via the `/admin/op/print/sticker/:id`
page (not surveyed). **v1 decision:** the app builds the sticker locally
from the order-detail payload it already has (`displayId`, customer
name/phone, items with name/variant/SKU/qty, payment option,
shipping address snapshot). That is the existing sticker's content. A
dedicated `GET /api/packing/queue/:id/sticker` endpoint is **deferred** —
add it only if the live sticker page is found to carry fields the detail
payload lacks (open item, §9).

### 2.7 What does NOT change

- Queue rule: `Confirmed` + `Packing Hold`, oldest first, cap 100, `total`
  counts all matches. **Not "today's orders"** — the queue is the whole
  backlog; only stats' `packed`/`held` are today-scoped (Dhaka day).
- Lock: `PackingLock` row, 30-min TTL, 409 `Order is being packed by
  another user`, prune on queue load, release on Back.
- Hold reasons (exact, validated `@IsIn`): `Product Missing`,
  `Stock Issue`, `Damaged Product`, `Waiting for Approval`,
  `Customer Request`, `Other`.
- Stock: packing never changes stock (ERP P13). No stock calls from the
  packing flow.
- Roles: the code role is **`packing_assistant`** (BA org role + backend
  `UserRole`). The plan's `packing_staff` is the same person, not a new
  role — do not invent one. There is **no `packing_supervisor`** role
  anywhere; v1 does not add one.
- Feature gate: controller keeps `@RequiresFeature('admin_packing')`.
  Whether packing is all-tenants or an add-on maps to that key (plan Q5).
- Prices: the queue payload carries no prices. The detail mapping must
  deliberately exclude `Order.total` and item `price` — packers never see
  prices (plan Q4 recommendation; flagged, not re-asked).

---

## 3. platform-api — one new public endpoint only

```
GET /api/public/tenants/:id/host
Auth: none (public — a tenant host is public DNS info)
Rate-limited (reuse RateLimitModule).
Response: { "id": "<tenant uuid = org id>", "slug": "<slug>",
            "name": "<store name>", "host": "<primary host>" }
404 when the tenant does not exist or has no usable host.
```

Host resolution (in order): primary `TenantDomain` with
`isPrimary = true` and `status IN (VERIFIED, ACTIVE)` → any `VERIFIED`/
`ACTIVE` domain → 404 (never guess `<slug>.faah.net`). The app needs this
because after org pick it only knows the org id; the tenant host is not
derivable from it. Follows the existing public-endpoint pattern
(`PublicAuthModeController`, `@Controller('public')`, no auth, no PII).
New controller file in `TenantsModule` (`public-tenant-lookup.controller.ts`)
+ spec. Note: `authorization-coverage.spec.ts` scans controllers — a
public handler must be explicitly marked public the way the existing
public controller is (verify the spec passes; if it requires `@Roles()`,
follow whatever exemption `PublicAuthModeController` uses).

---

## 4. Mobile auth — how the app signs in

Better Auth 1.7.28, `basePath /api/better-auth`. **Flutter calls the auth
host directly** (there is no same-origin Caddy proxy in a mobile app):
- Staging: `https://auth.staging.em.commercians.com`
- Production: `https://auth.em.commercians.com`
- Environment is a build-time config (`--dart-define APP_ENV=staging|prod`),
  never hard-coded per tenant.

### 4.1 Endpoints (all under `<auth-host>/api/better-auth`)

| Purpose | Call |
|---|---|
| Email/password sign-in | `POST /sign-in/email {email, password}` |
| Email OTP — send code | `POST /email-otp/send-verification-otp {email, type: 'sign-in'}` |
| Email OTP — sign in | `POST /sign-in/email-otp {email, otp}` |
| Password reset (OTP) | `POST /email-otp/request-password-reset {email}` then `POST /email-otp/reset-password {email, otp, password}` |
| Session (who am I) | `GET /get-session?disableCookieCache=true` |
| Sign out | `POST /sign-out` |
| List my organizations | `GET /organization/list` |
| Set active organization | `POST /organization/set-active {organizationId}` |
| TOTP challenge | `POST /two-factor/verify-totp {code}` |

Rate limits to respect: `/sign-in/email` 10/min/IP, OTP verify 10/min,
OTP send 3/min, lockout after 4 failed sign-ins → 15 min.
**Phone OTP is NOT offered** — server-side `normalizeLoginMethods`
forces `phoneOtp: false` until the SMS gateway is live. The app must not
show a phone method until that flag lifts.

### 4.2 Cookie handling — manual, not a cookie jar

Sessions are **host-only, per-origin cookies** (`httpOnly, secure,
sameSite: lax`, no `Domain`). A mobile HTTP client must not rely on
platform cookie storage (domains differ between auth host and tenant
host). The app therefore:
- stores the session cookie **name + value** in
  `flutter_secure_storage` after sign-in (name and value read from
  the `Set-Cookie` response header — `AuthApi.extractSessionCookie`);
- sends it as a literal `Cookie: <stored-name>=<value>` header on
  **every** API call (auth host and tenant host alike). The name is
  the one the server set: the auth host always sets
  `__Secure-better-auth.session_token` (`useSecureCookies: true`),
  and Better Auth only reads the cookie under that name — sending
  the value under the plain name makes `/get-session` answer "no
  session" (the 2026-11-30 OTP-login bug: sign-in succeeded, session
  load failed). A plain `Set-Cookie` (plain-HTTP dev host) stores the
  plain name instead; a token that arrives only in the response body
  (no `Set-Cookie`) is stored under the secure name, the auth host's
  default. A value stored by a pre-fix build (no name key) reads back
  under the secure name, so old sessions self-heal.
- sends `Origin: https://<tenant-host>` on tenant-host calls (the backend
  guard forwards Origin; a missing Origin on a cookie-bearing POST has
  403'd before — see the change-password fix, commit `98689694`);
- sends `Origin: https://<auth-host>` on every auth-host POST (Better
  Auth's origin/CSRF gate rejects an origin-less POST with 403
  "Missing or null Origin" — the 2026-12-01 Build #5 login bug: OTP
  send + social exchange failed while GETs worked);
- treats a 401 from any call as "session dead" → clear stored session →
  login screen. No silent re-login, no token refresh dance (BA sessions
  are 7-day, `updateAge` 1 day).

### 4.3 Settings-driven login methods

After org pick, the app fetches the tenant's `login_methods` from the
tenant host (`GET /api/system-settings/branding` — same source the admin
login uses) and shows **only enabled methods**, opening the default
method first. Password + email-OTP today; phone forced off server-side.
The login screen mirrors the redesigned admin widget's *logic* (email-first,
one-step-at-a-time, OTP code inside the widget) — it is not the same
React widget, it is a Flutter screen with the same behaviour and the
same compact visual language (§7).

### 4.4 Social sign-in — same central flow, app return (2026-11-30)

All login features everywhere (Boss order): the app offers the same
social providers as the tenant admin / console logins. Providers come
from the platform public endpoint (`GET
{console-host}/api/public/oauth-providers` — provider ids + central
auth host only, never secrets; `SocialProvidersApi`, fail-closed to an
empty list). Only configured providers render (1 = full-width
"Continue with Google", 2–3 = side by side, 0 = no row, no divider);
the UI is always built.

Flow (`SocialAuthService`, `flutter_web_auth_2`, custom scheme
`ecomate` — registered in AndroidManifest + iOS/macOS Info.plists):
1. Tap opens the system browser at
   `{centralAuthHost}/auth/social/start?provider=X&rt={app-return}`,
   where the return-to is the https marker
   `{centralAuthHost}/auth/social/app-return` — the central host's own
   path, accepted by `validateReturnTo` without a tenant-registry
   lookup (auth-service `social-handoff.ts`).
2. After the provider (and the central TOTP page, when the operator
   has it) the central host mints a one-time app code and redirects
   to `ecomate://auth/social?code=...` (errors/cancel to
   `ecomate://auth/social?error=...` so the browser flow always
   resolves).
3. The app exchanges the code via `POST /social/app-exchange`
   (`AuthRepository.signInWithSocialCode`) and continues through the
   normal post-login path (org picker).

**The exchange returns the SIGNED session-cookie value**
(`token.signature`, HMAC-SHA-256) as `token`, plus `cookieName` — NOT
the raw session token. BA 1.7 reads the session cookie through
`getSignedCookie`, which rejects an unsigned value outright: a raw
token sent back as a cookie makes `/get-session` answer "no session"
(proven by a failing-then-passing test, 2026-11-30). The same signed
value is also set as a `Set-Cookie` header on the exchange response.
The session lands in the same `SessionStore` as password/OTP sign-ins.
Only app-minted codes (`returnTo = 'app'`, sentinel org `'platform'`)
are accepted; web handoff codes are rejected and burned (fail-closed).
Server glue for this flow lives in `apps/auth-service/src/
social-handoff.ts` (`socialAppExchange` + `app-return` handling) —
the only auth-service change in this feature.

---

## 5. Flutter app structure — feature-first, module-ready

```
apps/packing/
  pubspec.yaml                 # Flutter 3.50 / Dart 3.14, see §5.4
  analysis_options.yaml        # flutter_lints, strict-ish
  lib/
    main.dart                  # wires AppConfig, DI, AppShell; nothing else
    app/
      app.dart                 # MaterialApp, theme mode, router root — exactly ONE
                               # MaterialApp for the app lifetime; the session-
                               # restore gate lives INSIDE it as the `home`
                               # widget (see §5.6). Never build two MaterialApps:
                               # swapping them reuses WidgetsApp state and the
                               # first app's initial route throws `widget.home!`
                               # on a null home — a solid grey screen in release
                               # (first APK, 2026-11-30). `error_handling.dart`
                               # installs the global error handler + readable
                               # error screen so a future build failure is visible
                               # instead of grey.
      app_config.dart          # --dart-define env (staging/prod), hosts
      module_registry.dart     # AppModule descriptors (see §5.1)
      app_shell.dart           # role/module-aware shell: bottom nav from registry
      router.dart              # named routes, auth guard, org-required guard
    core/
      api/
        api_client.dart        # http client: base URL per call, Cookie header, Origin, 401 handling
        auth_api.dart          # Better Auth calls (§4.1)
        tenant_api.dart        # platform-api public lookup (§3)
        packing_api.dart       # tenant-host packing calls (§6)
        api_exceptions.dart    # typed errors (unauthorized, conflict/lock, validation, offline, server)
      auth/
        session_store.dart     # secure-storage session cookie + active org persistence
        auth_repository.dart   # sign-in / OTP / sign-out / get-session orchestration
      theme/
        design_tokens.dart     # §7 — the single source of truth for sizes/colors
        app_theme.dart         # ThemeData light/dark built ONLY from tokens
      storage/
        app_database.dart      # Drift database (outbox + queue cache)
        outbox_store.dart      # pending mutations (pack/hold/scan) + sync
      printing/
        printer_service.dart   # PrinterService interface (discover/connect/print/retry)
        esc_pos.dart           # ESC/POS byte builder for the order sticker
        ble_printer.dart       # flutter_blue_plus transport
        network_printer.dart   # Wi-Fi TCP transport
        classic_printer.dart   # Android-only Classic SPP transport
      scanning/
        scan_router.dart       # order-ref vs product routing + leak guards (mirror packing-scan.ts)
        scan_matcher.dart      # SKU match (case-insensitive), order-ref regex
      utils/
        vibration.dart         # haptics wrapper (web-safe no-op)
        connectivity.dart      # online/offline stream
        logger.dart
    features/
      auth/
        data/   auth_repository_impl.dart (thin; delegates to core/auth)
        domain/ (value objects only if needed — keep thin)
        presentation/
          login_page.dart      # email-first, methods from settings
          otp_page.dart        # code entry inside the flow
          org_picker_page.dart # list orgs, pick, switch
      packing/
        data/
          packing_repository.dart   # queue/detail/scan/pack/hold/lock/history via PackingApi
          packing_models.dart       # QueueItem, PackItem, PackingStats, HistoryEntry (mirror admin types.ts)
        domain/
          verify_checklist.dart     # per-item verified qty, allVerified, auto-advance rule
          hold_reasons.dart         # the 6 reasons, exact strings
        presentation/
          queue_page.dart      # Scan / Packed / Held tabs + stats strip
          order_page.dart      # pick list, scan view, Pack button, Hold button
          scan_view.dart       # mobile_scanner camera view + manual SKU input
          hold_sheet.dart      # reason grid + notes (mirror HoldModal)
          history_page.dart    # Packed + My Hold (from history endpoint)
          help_page.dart       # printer limits incl. iOS Classic-SPP note (§5.5)
      printing/   # (thin feature shell around core/printing; owns printer pick + reprint UI)
        presentation/ printer_settings_page.dart
    shared/
      widgets/
        app_button.dart        # 42px primary button (token-driven)
        app_text_field.dart    # 38px, 16px font (no iOS auto-zoom)
        order_card.dart
        status_chip.dart
        empty_state.dart
        error_view.dart
  test/
    unit/   (scan_router, scan_matcher, verify_checklist, hold_reasons, api error mapping, outbox)
    widget/ (login flow, queue tabs, order page pack-gating, hold sheet)
    fakes/  (fake PackingApi, fake AuthRepository, in-memory Drift)
  ARCHITECTURE.md (this file)
```

### 5.1 Module registry — how a future module plugs in

```dart
class AppModuleDescriptor {
  final String id;            // 'packing', later 'orders', 'pos'
  final String title;         // bottom-nav label / Home tile label
  final IconData icon;
  final String route;         // '/packing', '/orders'
  final List<String> roles;   // org roles allowed: ['packing_assistant', ...]
  final bool Function() enabled; // feature-flag hook
  final ModuleStatus status;  // live | upcoming
  final List<ModuleSection> sections; // bottom-nav sections (live only)
  final WidgetBuilder? pageBuilder;   // live module with no sections
}
```

- `module_registry.dart` holds `allModules`. `app_shell.dart` filters by
  (a) the user's org roles from the session and (b) `enabled()`, and builds
  the bottom nav from the ACTIVE module's `sections` — never hard-coded
  in the shell. Upcoming modules never reach the nav.
- **v2 registers packing (live, sections Home / Queue / My Hold / Done /
  More) + Orders and POS as `upcoming`** (Boss, 2026-12-01: both WILL
  come into this app later). Home shows them as tiles with an "Upcoming"
  chip; they are visible now, openable only when their feature lands.
- **Plug-in contract:** a future module = one feature folder + one
  descriptor line in `allModules` (status `live`, its `sections`, and
  either a `pageBuilder` or a branch in the shell's module body — the
  packing branch is the pattern). No changes to the shell's nav code,
  no changes to existing features. A module with no sections renders
  its `pageBuilder` (or the placeholder) as a single page.
- Role gating is enforced twice: the shell hides what the role cannot see,
  **and** the backend enforces it (global guards). The shell is UX, never
  the security boundary.

### 5.1a Packing UI v2 — dual entry, real scanner, full errors (2026-12-01)

- **Home hub** (`home_page.dart`): today stats (Packed/Held/Queue),
  big "Scan sticker" entry, printer status, queue summary (top 3 +
  See all), module tiles from the registry (Packing live; Orders + POS
  Upcoming). Bottom nav is the packing module's sections: Home / Queue
  / My Hold / Done / More (`queue_page.dart` embedded, `history_page.dart`
  embedded per tab, `more_page.dart`).
- **Dual flow, one UI** (`PackEntry` in `order_page.dart`):
  list-first — pick from the queue → scan products → Pack prints the
  sticker (best effort) → auto-advance to the next queue order.
  sticker-first — batch-print stickers from the queue ("Print stickers"
  selection mode), carry them, packing starts by scanning a sticker
  (`sticker_scanner_page.dart` → `checkOrder` → `openOrder`) → Pack
  prints NOTHING (sticker already in hand) → back to the scanner, camera
  still open, next sticker opens the next order. A Reprint button (order
  page AppBar, sticker entry only) covers a damaged/lost sticker.
- **Real scanner** (`scan_view.dart`): full camera preview, animated
  viewfinder (corner frame + sweeping laser), torch toggle, manual code
  fallback, 1200 ms repeat dedupe (a duplicate scan counts once),
  camera paused while an order page sits on top and restarted on return,
  controller stopped + disposed on dispose. Camera denied → a blocked
  panel with how to enable it; manual entry stays available.
- **Errors are never silent**: offline (`OfflineException`) and API
  errors surface inline (scanner error banner, queue `ErrorView` +
  retry, order-page error text); empty + search-empty states use
  `EmptyState`; a 409 lock refusal shows inline ("being packed by X",
  no navigation); a scanned sticker for an already-packed order errors
  inline; wrong SKU = red toast (4 s gate) + vibrate `[150,100,150]`,
  success vibrate 100 ms. Leaving a half-packed order asks first
  (verified items > 0) — the lock is released only on confirm. Printing
  is always best effort and never blocks packing.

### 5.1b Desktop shell — rail, master-detail, keyboard (foundation, 2026-12-04)

- **Two shells, one registry.** `app_shell.dart` branches on
  `DesignTokens.desktopRailMinWidth` (900 px): narrow = the original
  bottom nav (unchanged, tests keep this path at the 800×600 default
  surface); wide = a `NavigationRail` built from the SAME module
  sections — the nav-from-registry plug-in contract (§5.1) is
  preserved; a rail destination is never hard-coded.
- **Master-detail Queue + order.** In the wide shell the packing
  Queue section is a list pane (fixed `desktopListPaneWidth`) plus a
  detail pane: an opened order renders `OrderPage(embedded: true)`
  INSIDE the pane — no route push, the queue list stays put. The
  embedded order page reports finish (packed/held/close) through
  `onClose` instead of `Navigator.pop`, applies the same
  leave-with-verified veto to the pane's close button, and releases
  the pack lock best-effort in `dispose` if torn down without its own
  finish path (section switch, window narrowed). `QueuePage
  (openInPane: true)` hands the opened order to the host instead of
  pushing.
- **Keyboard.** `Ctrl/Cmd + 1..9` jumps to a section (both shells,
  `CallbackShortcuts` at the shell root — modifier combos only, so
  wedge digits and text fields are never swallowed). USB
  keyboard-wedge scanners: `core/scanning/keyboard_wedge.dart`
  (`WedgeScanListener`) ports the admin web algorithm — printable
  burst accumulates, >200 ms inter-key gap resets (human typing never
  commits), Enter commits — as a global `HardwareKeyboard` handler so
  it works with no focused widget. Guards: the page's route must be
  current (dialogs eat their own keys), the primary focus must not sit
  in an `EditableText`, and modified keys are never scans. Wired on
  Queue (order-reference lookup → open, same funnel as the search
  submit) and Order (`scanProduct`) pages.
- **Tenant-switch state reset.** Switching store replaces the route
  stack (`/orgs` → `/app`), rebuilding the shell: rail selection,
  detail pane and page cubits are discarded; the module-access gate
  re-runs for the new tenant (UI gating) while every packing API stays
  behind the backend's permission/feature enforcement (admin_packing +
  manage_packing).
- **Honest printer paths.** Desktop: network TCP printers work; USB
  printers / system spooler are NOT built (help page says so);
  iOS stays BLE/MFi-only (§5.5).

### 5.2 Layer rules (non-negotiable)

- **No business logic in widgets.** Widgets render state and forward
  intents; `domain/` + `data/` decide.
- **No god-files.** One responsibility per file; a file over ~300 lines is
  a smell — split it.
- **Data layer talks HTTP only** through `core/api`; repositories map
  JSON → models and translate errors to `ApiException`s. No `http`
  imports outside `core/api`.
- **State:** `flutter_bloc` (Cubit) per screen, one Cubit per page,
  created in the route, closed on pop. No global mutable singletons
  except the DI container.
- **Online-first, offline fallback (Boss, 2026-12-13; Build 9):** NOT
  offline-first. Every read and mutation attempts the server first —
  even when the device believes it is offline. Reads serve the
  tenant-scoped cache ONLY on connectivity failure, always labelled
  stale with the cached-at time; a successful fetch overwrites the
  cache, and business/auth errors never fall back to cache. Mutations
  (pack/hold/scan) queue in the tenant-scoped Drift outbox ONLY on
  network failure and are labelled "pending sync", never
  server-confirmed; business errors surface and never queue. Replay
  is in `createdAt` order with per-order sequence preserved, triggered
  on connectivity regain, app resume, login/org-select (shell mount)
  and manual retry, with backoff and the 5-attempt cap. 401 pauses
  sync (rows kept, re-login prompted); 409/400/403/404 park as
  conflicts for human retry/discard — never silently dropped, never
  retried forever. Opening an order is never faked offline (the pack
  lock is a server fact; the cached queue is view-only), but an order
  already open/locked when connectivity drops can be finished and
  queued. Freshness: queue revalidates on screen open, the existing
  15 s poll while the queue screen is mounted, pull/manual refresh,
  resume, org switch and after every sync run. Web uses in-memory
  outbox/cache (does not survive reload) — web is not the offline
  packing surface. The server is the truth on reconnect: after sync,
  screens re-fetch online.
- **No prices anywhere in the app.** Models deliberately omit price
  fields; if the API ever returns one, the mapper drops it.

### 5.3 Testing rules

- `flutter analyze` clean, `flutter test` passing — every PR.
- Unit tests for all of `domain/` + `core/scanning` + `core/printing`
  (ESC/POS bytes) + API error mapping. Widget tests for the pack-gating
  rule (Pack disabled until all verified) and the hold sheet.
- Fakes, never real HTTP/Bluetooth in tests. Golden tests are out of
  scope for v1.
- Startup is covered by `test/widget/app_startup_test.dart`, which pumps
  the REAL `App` widget (real theme, real router, real `AuthRepository`).
  The earlier suite only pumped individual pages with `home:`, so it
  never exercised the startup path — and the blank-screen bug shipped.

### 5.4 Dependencies (pinned majors; exact versions resolved at scaffold)

| Need | Package | Why |
|---|---|---|
| HTTP | `http` | thin; manual cookie headers (§4.2) |
| Secure storage | `flutter_secure_storage` | session cookie + active org |
| State | `flutter_bloc` | Cubit per screen |
| DI | `get_it` | constructor injection |
| Scanning | `mobile_scanner` | ML Kit, Android+iOS+macOS+web (research-verified) |
| Offline DB | `drift` + `sqlite3_flutter_libs` | outbox + cache; Drift is the maintained 2026 default (avoid Hive/Isar/Realm) |
| BLE | `flutter_blue_plus` | de-facto BLE stack |
| Vibration | `vibration` (or `flutter_vibrate`) | wrong-SKU / success haptics |
| Connectivity | `connectivity_plus` | online/offline stream |
| Value equality | `equatable` | model/bloc state |

Printing has **no single canonical ESC/POS package** (research §3) —
`core/printing` therefore owns the ESC/POS byte builder itself and uses
transports only (`flutter_blue_plus` for BLE, raw `Socket` for Wi-Fi,
platform channel / `flutter_bluetooth_serial`-class plugin for Android
Classic SPP). Printer compatibility is proven per model by a hardware
spike against the real printer(s) — it cannot be proven in CI.

### 5.5 Printer limits — in-app help note (Boss decision)

The app tries to make **any** printer type work (BLE, Classic on Android,
Wi-Fi/network, USB where the platform allows) with retry + reprint. The
help page (`help_page.dart`) states plainly, fully in the active UI
language (English or Bangla — never mixed):
- **iOS cannot reach generic Bluetooth Classic (SPP) printers at all —
  Apple platform limit, no app can work around it.** iOS needs a BLE or
  MFi-certified printer.
- Android can use Classic SPP.
- If a printer will not connect, the help page lists the supported types
  and the retry/reprint path. No silent failure: a failed print always
  surfaces with a reprint action.

### 5.6 Startup — one MaterialApp, visible failures (2026-11-30 fix)

- Exactly ONE `MaterialApp` for the app lifetime (`app.dart`). The
  session-restore gate (`_StartupGate`) is the `home` widget and
  replaces itself with `/login`, `/orgs` or `/packing` once restore
  completes. The first APK built two MaterialApps (loading, then real);
  Flutter reused the WidgetsApp state across the swap and the first
  app's initial route threw `widget.home!` on a null home — a solid
  grey screen in release mode, proven by a widget test that pumps the
  real `App` (`test/widget/app_startup_test.dart`).
- Session restore times out after 10s (`App.restoreTimeout`) and any
  restore error falls through to the login page — never a permanent
  spinner.
- `main()` installs the global error handler first
  (`error_handling.dart`): `ErrorWidget.builder` shows the error
  message on screen instead of the grey box, and
  `FlutterError.onError` / `PlatformDispatcher.onError` keep reporting.
- `AndroidManifest.xml` must declare `android.permission.INTERNET` —
  it was missing, so every API call would have failed even after the
  login screen rendered.

### 5.7 Loader — one animated EcoMate mark, no spinners (2026-11-30)

Every loading state in the app uses `EcoMateLoader`
(`shared/widgets/brand_mark.dart`) — the V2 mark breathing gently
(scale 0.92 → 1.08, 1100 ms, ease-in-out). The mark is NEVER rotated
and NEVER a `CircularProgressIndicator`: no spinner may remain in
`lib/` (gated by grep in review). Theme-aware per the brand
guideline: brand blue #1446CB on light, white mark on dark; the
`white` variant is for filled primary surfaces only (inside
`AppButton`'s loading state, the Pack button, printer buttons).
Sizes: small 20 (inline), medium 36, large 56 (full-page gates).

### 5.8 Build 11 — desktop pane everywhere, EN/BN, window lifecycle

- **Pane from every section:** on wide windows (≥900px) Home/My Hold
  open orders into the same master-detail pane as Queue (section left,
  order right, leave-veto + lock semantics unchanged); narrow keeps
  the full-screen push. Customer address (name/phone/address incl.
  thana/district when the payload carries them; no prices/payment)
  shows compactly in the order pane.
- **Arrow-key queue nav (desktop):** Up/Down highlight, Enter opens.
  The handler registers after the wedge scanner's, so a scan burst's
  Enter commits the scan first; search-field focus and Ctrl/Cmd/Alt
  combos (Ctrl+1..9) pass through untouched.
- **Window frame restore, no new dependency:** macOS uses AppKit
  frame autosave (`EcoMateMainWindow`) + visible-screen clamp;
  Windows persists frame/maximized/DPI in
  `HKCU\Software\EcoMate\WindowFrame`, restored clamped to the
  monitor work area and the 800x560 minimum (which stays enforced).
- **Close-with-pending-sync warning (Windows/macOS):** native close
  (WM_CLOSE / windowShouldClose / Cmd+Q) asks Dart over the
  `ecomate/window` channel; pending/conflict rows show a confirm
  dialog (data safe on device, syncs next launch). A second close
  attempt while the dialog is up force-closes. Mobile unaffected.
- **EN/BN dual language:** type-safe `AppStrings` + `EnStrings` +
  `BnStrings` (`core/l10n/`); compiler enforces completeness. Device
  locale `bn*` defaults to Bangla, else English; manual switch (More
  + login) persists in secure storage and applies instantly. Bangla
  is colloquial আপনি-form with transliterated terms; counts/times use
  Bangla digits, identifiers (order ID/SKU/phone/IP) stay Latin. No
  bundled font — the system font's Bengali fallback renders Bangla.
  Printed stickers stay English (thermal printer charset); server
  text (status names, server errors) passes through verbatim.


---

## 6. API contract (mobile ↔ tenant backend)

Base: `https://<tenant-host>/api`. All calls send the BA session cookie
+ `Origin: https://<tenant-host>`. Error mapping: 401 → re-login; 409 →
lock message (`being packed by X`); 400 → show server message; 5xx/offline
→ outbox/retry path.

| Call | Existing / New |
|---|---|
| `GET /packing/queue?search=` | existing — Scan tab (Confirmed + Packing Hold) |
| `GET /packing/queue/:id` | existing — open + lock |
| `GET /packing/queue/:id/detail` | existing — full detail beyond the capped page |
| `GET /packing/check/:code` | existing — open by scan/typing |
| `POST /packing/queue/:id/scan {code}` | **NEW §2.2** |
| `POST /packing/queue/:id/done {verificationMode}` | existing + enum validation + §2.3 enforcement |
| `POST /packing/queue/:id/hold {reason, notes?}` | existing + §2.4 event |
| `DELETE /packing/queue/:id/lock` | existing — Back releases |
| `GET /packing/stats` | existing — per-packer today stats (no `all`) |
| `GET /packing/history?packerId=me` | existing route + §2.5 role fix — Packed + My Hold tabs |
| `GET /system-settings/branding` | existing — `login_methods` (which login methods to show) |
| `GET /api/public/tenants/:id/host` | **NEW platform-api §3** |

Polling: queue 15 s, stats 30 s (same as admin). The scan step never
polls — the camera session is the input.

### Scan routing (mirror of admin `packing-scan.ts` — port the guards)

- `ORDER_REF_RE = ^(ORD|RTN)-\d{6}-\d{4}$` (case-insensitive); URLs
  containing one also resolve to the order id.
- No order open → value goes to the order step.
- Order open + value is an order reference → **ignored silently** (camera
  leak from the order step — never a wrong-SKU error).
- Order open + product code → `POST /scan`; wrong → red + vibrate
  `[150,100,150]`, gated to one toast per value per 4 s; right → vibrate
  `100`, qty +1, auto-advance 450 ms when the item completes.
- Already fully verified → info toast, no event.
- Strict Scan blocks tap-to-verify; Manual allows tap increment (toggle
  back to 0 when full). Default `strict_scan`.

---

## 7. Design tokens (from UI preview v3 — must match exactly)

The preview is the direct usable app, not a mockup. These tokens are the
single source of truth; `design_tokens.dart` owns them and `app_theme.dart`
only consumes them. **Preview tokens must match the real build exactly**
(Boss: previews usually look right and implementation goes wrong).

| Token | Light | Dark |
|---|---|---|
| Primary brand blue | `#1446CB` | `#5B8CFF` (lifted for dark) |
| Background | near-white `#f7f9fb` | `#04060f` |
| Card surface | white | `#0d1226` |
| Text | near-black | near-white |
| Warning amber | crisp amber (not muted) | same, lifted |
| Danger red | crisp red (not muted) | same, lifted |
| Radius | 4px max (cards/buttons) | same |
| Primary button height | 42px | same |
| Scan button height | ~50px | same |
| Text field height | 38px, **font 16px** (no iOS auto-zoom) | same |
| Bottom tab bar height | 43px | same |
| iOS safe-area | insets respected | same |
| Small screens | compact layout under 360px wide | same |

Style rules: minimalist + clean, never bulky; compact heights everywhere;
colours clean and vibrant, never dull/muted/hazy; fresh feel; premium on
Android **and** iOS, any phone. No heavy cards, less padding than a
generic app. The login screen follows the redesigned admin widget's
visual language (compact floating card, minimal text, logo+name inside
the widget, Terms/Privacy in the page footer, never inside the card).
The login brand mark is the official V2 three-leaf "E" from
brand/01_Main-Icon (blue on light, white on dark), rendered from the
bundled SVGs in `assets/brand/` — never a generic icon. The app primary
is the EcoMate brand blue (`#1446CB` light / `#5B8CFF` dark) from
brand/05_Tokens, not the earlier preview green.

---

## 8. Gates (same standard as the rest of EcoMate)

- Flutter: `flutter analyze` clean + `flutter test` passing +
  `flutter build apk` (debug) succeeds. A green build is NOT proof of a
  runnable app — the APK build is the smoke proof; iOS is
  `flutter build ios --no-codesign` when a macOS runner is available
  (this VM is Linux: APK + `flutter build web` as the compile proof).
- Backend: CI commands verbatim — `npx prisma generate && npx tsc -p
  ../../packages/shared-types/tsconfig.json && npx nest build &&
  npx jest --no-coverage` (backend job also adds the feature-flags
  tsconfig + ignores `integration`/`tenant-runtime-isolation` tests).
  **Never** accept a bare `tsc --noEmit` pass (root tsconfig has
  `"files": []` in some apps — it checks nothing).
- Migrations: additive-only; new model + RLS; `rollback.sql` alongside;
  the guards job greps migrations for `DROP TABLE|COLUMN`, `TRUNCATE`,
  `DELETE FROM`.
- Push flow: direct commits + push to `staging` via the
  established `github push-files` snapshot flow with manifest + sync
  record. CI (`ci.yml`) is `workflow_dispatch`-only — nothing runs on
  push; run the CI commands locally and report the numbers. Do NOT
  deploy to staging from this build — the parent handles deploy + live
  verification on the Canary tenant.

---

## 9. Open items / assumptions (to resolve, not to silently improvise)

1. **Sticker shape.** The admin sticker page
   (`/admin/op/print/sticker/:id`) was not surveyed. v1 builds the
   sticker from the order-detail payload (§2.6). If the live sticker
   carries fields the detail payload lacks, add
   `GET /packing/queue/:id/sticker`.
2. **Tenant host for custom-domain tenants.** The public lookup returns
   the primary verified domain (§3) — for a custom-domain tenant that is
   the custom host, which the app can call the same way. Verify live on
   Canary (faah.net) first; custom domains second.
3. **Printer hardware spike.** No printer model has been tested with any
   framework. Before calling printing "done", run the app against the
   real printer(s) on Android + iOS and record BLE vs Classic vs Wi-Fi
   per model.
4. **Login-methods source.** The app reads `login_methods` from
   `GET /system-settings/branding` on the tenant host — verify that
   endpoint is reachable with a BA session from the app (it is public-ish
   for the admin login; confirm the guard allows it).
5. **`verificationMode` on the admin.** The admin sends `strict_scan` by
   default and never calls `/scan`; §2.3's "no events → proceed" rule
   keeps it working. If the admin later calls `/scan`, enforcement
   applies to it too — by design.
6. **Role name.** The app uses `packing_assistant` everywhere (code
   truth). If Boss wants the display name "packing_staff", that is a
   label change only, never a new role.
