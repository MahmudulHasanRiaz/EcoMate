# EcoMate Rust Auth — Better Auth Compatibility Design (Batch 0, Lane B)

Date: 2026-12-22 (Asia/Dhaka). Evidence: repo `MahmudulHasanRiaz/EcoMate` main
`69d487c`, read via GitHub connector 2026-12-22. No secret values recorded.
Parent plan: `PLAN.md` §6. Auth cutover is LAST, separately gated.

## 0. Headline verdict

Auth is not "a login endpoint". It is a central multi-origin identity service
(`apps/auth-service`, Better Auth **1.7.30** pinned, `@better-auth/core` 1.7.30,
`@better-auth/drizzle-adapter` 1.7.30, `@better-auth/utils` 0.5.2, drizzle-orm
0.45.4, pg 8.23.1, bcryptjs ^3.0.3 — `apps/auth-service/package.json`) with
organization + admin + twoFactor + emailOTP + phoneNumber plugins, two custom
handoff plugins (impersonation, social), custom databaseHooks carrying real
security policy, internal service routes, and HTTP session validation consumed
by tenant-api and platform-api. Rust must replicate **wire + DB + cookie +
crypto formats exactly**, or every existing session/password/TOTP breaks.
Feasible: all state is in Postgres (`ecomate_auth`), formats are deterministic.
Hard part: several Better Auth internal crypto encodings are not in EcoMate's
repo — they must be extracted from the pinned 1.7.30 dist and pinned with
golden vectors before any Rust auth code is trusted (§9 spike list).

## 1. Current architecture (evidence)

- One central instance, one DB `ecomate_auth`, all origins: tenant subdomains
  (`*.faah.net` / `*.ecomate.bd`), console (`em.commercians.com`), verified
  custom domains (`apps/auth-service/src/auth.ts` header, D1=A/D2=A).
- Sessions **per-origin**: host-only cookies, no Domain attribute, no
  cross-subdomain cookies; separate login per host (D14=A, `auth.ts`,
  `auth-options.ts` advanced block: `useSecureCookies: true`,
  defaultCookieAttributes `sameSite=lax, httpOnly, secure`,
  cookiePrefix default `better-auth`, `disableOriginCheck: false` explicit,
  `trustedProxyHeaders: true`, ip headers `x-forwarded-for` + optional
  `AUTH_TRUSTED_PROXIES`).
- Dynamic baseURL with allowedHosts, **no fallback — fail closed**; unknown
  host → 500 `auth_handler_error`, process survives (`auth-options.ts`,
  `server.ts`). basePath `/api/better-auth`. appName `EcoMate` (= TOTP issuer).
- trustedOrigins: config allowlist (`AUTH_TRUSTED_HOSTS`) OR live platform
  tenant registry (tenant subdomains + verified/active custom domains, fetched
  from platform `GET /internal/tenants/registry`, cached 60 s, last-good on
  outage, custom domains fail closed) — `tenant-registry.ts`, `auth-options.ts`.
- OAuth settings resolved at boot with bounded retry (default 5 attempts,
  500 ms base) + background refresher that **rebuilds the BA instance** when
  platform-stored credentials change; env wins per provider, stored
  `enabled:false` disables even with env (`oauth-settings-loader.ts`,
  `oauth-settings-refresher.ts`, `auth.ts` proxy). Rust equivalent: atomic
  config swap (ArcSwap-style) of provider config; no restart needed.
- Port 4200 default; public `https://auth.em.commercians.com` (staging
  `auth.staging.em.commercians.com`), internal `http://auth:4200`
  (`config.ts`, `.env.example`). Env names in §8.
- Legacy auth is gone: Better Auth only, no JWT/refresh dual-acceptance
  (root `.env.example` note; MEMORY 2026-12-21). Rust must not reintroduce it.

## 2. Database schema (`ecomate_auth`) — shared truth, no fork

From `apps/auth-service/src/database/schema.ts` (Drizzle map of live DDL).
Rust uses the same tables via SQLx; no competing migrations.

BA tables (text PKs, client-generated ids; camelCase columns):
- `user`: id, name, email (unique), emailVerified, image, createdAt, updatedAt,
  twoFactorEnabled, phoneNumber (unique), phoneNumberVerified, platformRole
  (SUPERADMIN/BILLING/SUPPORT/READONLY, `input:false` never client-settable),
  role, banned, banReason, banExpires.
- `session`: id, expiresAt, token (unique), createdAt, updatedAt, ipAddress,
  userAgent, userId FK cascade, activeOrganizationId, impersonatedBy.
  Indexes: token unique, (userId, expiresAt), (expiresAt).
- `account`: id, accountId, providerId, userId FK cascade, accessToken,
  refreshToken, idToken, access/refreshTokenExpiresAt, scope, password
  (credential hash lives here, providerId `credential`), timestamps.
  (providerId, accountId) index deliberately NOT unique — duplicate check owed.
- `verification`: id, identifier, value, expiresAt, timestamps;
  index (identifier, expiresAt). Holds OTPs / reset / verification tokens
  (values encrypted where plugin configured, §4).
- `organization`: id, name, slug (unique), logo, createdAt, metadata.
- `organizationRole`: id, organizationId FK cascade, role, permission (JSON
  text), timestamps — dynamic access control rows.
- `member`: id, organizationId FK, userId FK, role default `member`, createdAt.
  (Composite (organizationId,userId) index drift noted in schema comments —
  catalog diff owed before any DDL change; Rust adds no DDL.)
- `invitation`: id, organizationId, email, role, status default pending,
  expiresAt (48 h), inviterId FK.
- `twoFactor`: id, secret (encrypted), backupCodes (encrypted), userId FK,
  verified default true, failedVerificationCount, lockedUntil.

Service-owned tables (not BA models, no FKs by design):
- `login_lockout`: email PK (lower-cased), failedAttempts, lockoutUntil, updatedAt.
- `impersonation_handoff`: id, tokenHash unique (SHA-256 hex of 32-byte hex
  token), organizationId, targetUserId, adminUserId, adminSessionTokenEnc,
  expiresAt, usedAt, consumedIp/UserAgent, createdAt. TTL default 900 s
  (`IMPERSONATION_TTL_SECONDS`, clamp min 60).
- `social_handoff`: id, codeHash unique (SHA-256 hex), userId, organizationId,
  returnTo, expiresAt, usedAt, consumedIp/UserAgent, createdAt. TTL default
  300 s (`SOCIAL_HANDOFF_TTL_SECONDS`). Single-use atomic claim, hashed at rest.

Timestamp trap: auth spike found raw-pg parsing under Asia/Dhaka shifts 6 h;
Drizzle adapter golden 42/42 under UTC (migration topic). Rust/SQLx must
golden-test timestamptz round-trip under both TZ settings before cutover.

## 3. Password hashing — dual format, must verify both

Evidence `auth-options.ts` emailAndPassword.password.verify:
- Stored hash starting `$2` → **bcrypt** (console operators, bcrypt-12),
  verified with bcryptjs.compare. `hash` NOT overridden.
- Everything else → BA default **scrypt** (`verifyPassword` from
  `better-auth/crypto`); new/changed passwords become scrypt, fleet converges.
- BA scrypt format (docs + compat research, verify against 1.7.30 dist in
  spike): `salt:key` hex, salt 16 random bytes, N=16384, r=16, p=1, dkLen=64,
  password NFKC-normalized first. Salt encoding subtlety (hex string used as
  UTF-8 salt bytes vs decoded bytes) is exactly the kind of detail the spike
  must pin with a golden vector generated by the real 1.7.30 code.
- requireEmailVerification: false (preserved legacy behaviour — unverified
  users sign in; do not newly block). Password reset token TTL 900 s,
  `revokeSessionsOnPasswordReset: true`. Email verification link TTL 24 h.
- Rust: `scrypt` crate (RustCrypto) + `bcrypt` crate + `unicode-normalization`
  (NFKC). Verify dispatch identical (`$2` prefix). New hashes: same scrypt
  format/params so Node can still verify during coexistence/rollback —
  **bidirectional compatibility is a cutover gate**, not a nicety.
  Password length validation counts JS UTF-16 code units in BA — replicate
  bounds exactly (spike: confirm min/max in 1.7.30 defaults; EcoMate does not
  override in auth-options).
- CPU cost: scrypt N=16384 r=16 ≈ 32 MB / ~50-100 ms per verify. Rust: run on
  bounded blocking pool with semaphore (PLAN §8), never on async workers;
  rate limits (§5) bound abuse. Measure vs Node bcryptjs/scrypt numbers.

## 4. Sessions, cookies, tokens

- Session: expiresIn 7 d, updateAge 1 d sliding refresh, freshAge 1 d
  (sensitive-endpoint freshness gate), cookieCache enabled maxAge 300 s
  strategy `compact` (`auth-options.ts` session block).
- Cookie names: prefix `better-auth` default → `better-auth.session_token`
  (with `__Secure-` prefix when secure cookies on — server.ts matches
  `name.endsWith('session_token')`), plus session-data cookie for cookieCache,
  `better-auth.two_factor` challenge cookie (600 s, signed), trust-device
  cookie `trust_device` (30 d = 2592e3 s, signed `token!trustIdentifier`
  HMAC via `@better-auth/utils/hmac` createHMAC with BA secret —
  `auth-options.ts` Q11 hook). All host-only, SameSite=Lax, HttpOnly, Secure.
- Session token: opaque, stored plaintext in `session.token` (unique index),
  cookie value is signed (BA signed-cookie format). Exact token alphabet/
  length, signature algorithm/encoding, cookieCache `compact` encoding, and
  id generation (user/session/account ids) are BA-internal — spike §9.
  Rust must accept existing cookies (no mass logout at cutover) and issue
  cookies Node accepts (rollback).
- Revocation: revoke-session / revoke-sessions / revoke-other-sessions /
  list-sessions endpoints; password reset revokes all; admin impersonation
  sessions carry `impersonatedBy`, duration = impersonation TTL (900 s).
- "Session expired" banner semantics: only truly-expired sessions, never
  never-logged-in visitors (Boss rule 2026-12-21) — frontend behaviour, but
  Rust get-session responses (null vs error shapes) must not break it.

### How tenant-api / platform-api validate today
HTTP, not DB: `apps/backend/src/auth/central-auth.client.ts` (platform twin in
`apps/platform-api/src/auth/central-auth.client.ts`) calls
`GET /api/better-auth/get-session?disableCookieCache=true` on
`AUTH_INTERNAL_URL` (fallback `AUTH_SERVICE_URL`, default `http://auth:4200`),
forwarding Cookie + tenant Host + synthesized Origin; internal calls carry
`x-platform-service-token: INTERNAL_SERVICE_SECRET`. Client-side caches:
session 45 s (positive+negative), membership 45 s, bulk memberships 45 s/5 s
empty/5 min stale, linked-account 60 s; in-flight dedupe; 10 s timeout;
fail-closed on upstream failure. Membership checked per staff request via
`/internal/membership(s)`.
Rust design: Phase 1 (tenant/platform Rust, auth still Node) — keep this exact
HTTP client contract, caches and TTLs. Phase 2 (Rust auth live) — same HTTP
contract served by Rust; optional later direct-DB validation inside
`ecomate-auth` crate only if numbers justify, replicating sliding refresh,
freshAge, ban checks, impersonation and cookie unsigning bit-for-bit.
Do not change validation topology and auth implementation in the same step.

## 5. Plugins and policy that must replicate exactly

- **organization**: roles owner/admin/cashier/packing_assistant/employee
  (staff only; customers never members), dynamicAccessControl enabled,
  allowUserToCreateOrganization false, creatorRole owner, invitation 48 h,
  organizationLimit checker (platform-aware, fallback `AUTH_ORG_LIMIT` 5),
  membershipLimit `AUTH_MEMBERSHIP_LIMIT` 100. Backend
  computeEffectivePermissions stays authoritative; org roles are coarse gates.
- **admin**: roles operator (only `user:impersonate`) and user (nothing);
  `admin` role deliberately undefined (fail-closed), adminUserIds never set;
  break-glass = direct DB role update. Impersonation session duration 900 s.
- **twoFactor**: TOTP digits 6, period 30, HMAC-SHA1, ±1 window, issuer
  `EcoMate`; backup codes 10 × length 10, `storeBackupCodes: encrypted`;
  accountLockout 10 failed / 900 s (`failedVerificationCount`, `lockedUntil`).
  Custom hooks extend the gate beyond BA defaults:
  - social sign-in TOTP gate (Q11, `databaseHooks.session.create.before`):
    TOTP user via OAuth gets challenge cookie instead of session, trust-device
    honoured, stale session cookie cleared; `AUTH_SOCIAL_TOTP_STRICT` flag.
  - email-OTP sign-in TOTP gate for console operators only (tenant staff
    exempt by design); trust-device honoured.
  - twoFactor disable guard in `databaseHooks.user.update.before`.
- **emailOTP**: 6 digits, 900 s, allowedAttempts 5, `storeOTP: encrypted`,
  disableSignUp true, resendStrategy rotate; send hook rejects unknown email
  (`USER_NOT_FOUND` — note: this is enumerable by design today, replicate,
  don't silently "fix" during port). H4 hook: email-OTP sign-in must never
  delete an unverified user's password account — returns 403 with exact
  message instead (BA default would revoke accounts+sessions).
- **phoneNumber**: 6 digits, 900 s, allowedAttempts 5, validator
  `^\+8801[3-9]\d{8}$`. (Memory said plaintext OTP storage in 1.7.28; current
  config sets emailOTP storeOTP encrypted — phone plugin storage format must
  be confirmed in spike; do not assume.) SMS sender gates BEFORE spending:
  tenant resolve → user exists by exact +880 number → member of tenant org;
  failures log `auth.sms.not_sent` and return silently (anti-enumeration /
  SMS-burn); platform relay consumes tenant SMS balance; sender never throws
  (`sms-sender.ts`). Providers MiMSMS (proven prod), BulkSMSBD/Automas
  adapters, UmmahHostBD unimplemented (no docs — never guess endpoint).
- **OAuth social**: google/github/facebook built-in providers from env or
  platform settings (§1 refresher); empty id/secret = disabled;
  accountLinking enabled, `requireLocalEmailVerified: false` (provider must
  assert verified email; linking marks local verified). Fixed-host callbacks
  only (no wildcard redirect) → social handoff plugin bridges tenant hosts:
  `/auth/social/start|landing|consume|app-exchange|app-return`, 5-min
  single-use hashed codes, returnTo validation. genericOAuth only for fake
  IdP in tests (`AUTH_FAKE_IDP_*`) — keep equivalent test IdP for golden suite.
- **Impersonation handoff**: `/internal/impersonation/issue` +
  `/impersonation/consume`; 32-byte hex token, SHA-256 at rest, 900 s,
  single-use, admin session token stored encrypted (`adminSessionTokenEnc` —
  encryption format spike), host checks via registry.
- **databaseHooks**: platformRole stripping on user create/update, plus the
  TOTP/H4 hooks above. These are security policy — port as explicit Rust
  middleware/service checks with tests per hook, not as framework magic.

### Lockout + rate limits (three layers, all replicate)
1. Account lockout (`lockout.ts`, `login_lockout` table): 4th consecutive
   failed password login locks 15 min (`AUTH_LOCKOUT_MAX_ATTEMPTS` /
   `AUTH_LOCKOUT_MINUTES`); success resets. Keyed by lower-cased email.
2. IP limits (`ip-limits.ts`, in-memory today): 10 failed sign-ins/IP/60 s →
   block `/sign-in/email` 15 min; 10 MFA verify attempts/IP/600 s → 429 rest
   of window. Env: `AUTH_IP_SIGNIN_*`, `AUTH_IP_MFA_*`. In-memory = per-replica
   semantics today; Rust: Redis-backed only if behaviour change is approved
   as its own decision — default replicate per-process, note the difference.
3. BA rateLimit: window 60 s, max 100/IP+path; customRules incl.
   `/sign-up/email` 10, `/request-password-reset` 3, `/send-verification-email`
   3, `/phone-number/send-otp` 3, `/phone-number/verify` 10,
   `/sign-in/email-otp` 100, `/email-otp/reset-password` 10, handoff/social
   consume paths 20, `/get-session` + org list/full 600 (all per 60 s).
   Storage: BA default (in-memory unless configured — spike confirm; no
   secondaryStorage in auth-options). 429 body/headers parity required.
Client IP: x-forwarded-for + trusted proxies (§1); `client-ip.ts` rules port
exactly — wrong IP = wrong buckets = lockout bypass or mass block.

## 6. Internal routes (service-to-service contract)

All require `x-platform-service-token` == `INTERNAL_SERVICE_SECRET`,
timing-safe compare (`internal-routes.ts`). Surface includes
`/internal/users` (+ by-email, search, role-sync), `/internal/membership`,
`/internal/memberships`, `/internal/organizations/provision`,
`/internal/impersonation/issue`, session listing/revocation for operators,
MFA state/reset for users (tests: internal-users, internal-users-mfa-sessions).
Exact request/response shapes are part of the parity corpus — extract from
`internal-routes.ts` + `database/internal-ops.ts`/`org-ops.ts` in Batch 6
inventory; tenant/platform Rust clients must not change shape at auth cutover.

## 7. Rust design

Crate `ecomate-auth` (PLAN §2) + thin `auth` binary; axum router mounted at
`/api/better-auth` plus `/internal/*`, `/auth/social/*`, `/health`, `/metrics`
(same paths). SQLx against `ecomate_auth`, own small pool (budget in PLAN §4).
- Crypto crates: `scrypt`, `bcrypt`, `unicode-normalization`, `hmac`+`sha2`,
  `subtle` (constant-time), `rand`/`getrandom` (tokens/ids — alphabet/length
  per spike), TOTP: implement RFC 4226/6238 directly on hmac/sha1 (small,
  exact ±1 window + replay rules per BA) or `totp-rs` if it matches BA
  secret encoding (base32) — decide after spike; backup-code + OTP +
  twoFactor-secret encryption: algorithm from spike (BA symmetric encryption
  keyed by `BETTER_AUTH_SECRET`), likely `chacha20poly1305` or `xsalsa20poly1305`
  family — **do not guess**.
- OAuth: `oauth2` crate for google/github/facebook code flow + PKCE/state
  formats compatible with BA (state cookie signing spike); userinfo mapping
  and account-linking rules per §5; provider config hot-swap (§1).
- Mailer/SMS: lettre SMTP (same templates/subjects/links — mailer.ts parity),
  SMS via same platform relay contract + gates (§5); never-throw semantics.
- Errors: BA error body shape (`code`, `message`, status) replicated per
  endpoint; corpus from Node responses, incl. H4 403 message verbatim.
- Origin/CSRF check, trustedOrigins, dynamic baseURL fail-closed, security
  headers: replicate; evil-Origin tests exist today (2026-11-26 finding) —
  port those tests.
- Observability: same log event names (`auth.sms.not_sent`, etc.), metrics
  endpoint; masked phone in logs (`+88017****678`).

## 8. Env parity (names only)

`AUTH_DB_URL`, `BETTER_AUTH_SECRET`, `INTERNAL_SERVICE_SECRET`, `AUTH_PORT`
(4200), `AUTH_PUBLIC_URL`, `AUTH_INTERNAL_URL`, `AUTH_HOST`,
`AUTH_ALLOWED_HOSTS`, `AUTH_TRUSTED_HOSTS`, `AUTH_CONSOLE_HOSTS`,
`AUTH_BASE_PROTOCOL`, `AUTH_TRUSTED_PROXIES`, `AUTH_TENANT_PRIMARY_DOMAIN`,
`AUTH_PLATFORM_API_URL`, `AUTH_GOOGLE_ID/SECRET`, `AUTH_GITHUB_ID/SECRET`,
`AUTH_FACEBOOK_ID/SECRET`, `AUTH_ORG_LIMIT`, `AUTH_MEMBERSHIP_LIMIT`,
`AUTH_LOCKOUT_MAX_ATTEMPTS`, `AUTH_LOCKOUT_MINUTES`, `AUTH_IP_SIGNIN_*`,
`AUTH_IP_MFA_*`, `IMPERSONATION_TTL_SECONDS`, `SOCIAL_HANDOFF_TTL_SECONDS`,
`AUTH_SOCIAL_TOTP_STRICT`, `AUTH_OAUTH_BOOT_RETRY_ATTEMPTS/BASE_MS`,
`AUTH_MAIL_MODE`, `AUTH_SMS_MODE`, `AUTH_DRIZZLE_POOL_MAX` (rename only with
alias), `AUTH_FAKE_IDP_*` (test). Fail-closed boot on missing required
secret/DB (DEFAULT_TENANT_ID lesson). Same names/defaults as `config.ts`.

## 9. Spike list — BA 1.7.30 internals to pin BEFORE coding (unknowns)

Extract from pinned dist (`better-auth@1.7.30`, `@better-auth/utils@0.5.2`)
in a scratch env; generate golden vectors with the real code; commit vectors
(not secrets) to parity corpus:
1. scrypt salt handling (hex-string-as-UTF8 vs decoded), NFKC, format.
2. Signed cookie format (value + signature encoding, HMAC alg, secret use),
   session token length/alphabet, id generation alphabet/length per model.
3. cookieCache `compact` encoding + signing; get-session response shape with
   and without cache; sliding-refresh write conditions.
4. Symmetric encryption format (OTP store, backup codes, twoFactor secret,
   adminSessionTokenEnc, account OAuth tokens if encrypted): alg, KDF from
   BETTER_AUTH_SECRET, nonce/IV layout, encoding.
5. Verification identifier/value formats per flow (email OTP, phone OTP,
   reset token, verification token): identifier strings, attempt counting
   storage, expiry cleanup.
6. TOTP secret encoding, otpauth URL format, backup code charset/format,
   trust-device cookie payload/HMAC input, two_factor challenge cookie payload.
7. OAuth state/PKCE cookie formats, callback error redirects, account row
   writes, idToken handling per provider.
8. Rate-limit storage + 429 shape; origin-check failure shape; error codes
   catalogue per endpoint.
9. Phone OTP storage (plaintext vs encrypted in 1.7.30) + verify attempt logic.
10. Impersonation/social handoff consume responses + cookie issuance details
    (EcoMate code — readable, just corpus it).

## 10. Compatibility proof tests (cutover gate)

Against staging auth DB copy + synthetic users, Node vs Rust diff = 0:
- Password: scrypt hash created by Node verifies in Rust and vice versa;
  bcrypt-12 legacy verifies; NFKC edge passwords; wrong-password lockout
  counting (4th locks 15 min, success resets).
- Session: cookie issued by Node accepted by Rust get-session and vice versa;
  sliding refresh, freshAge gate, revoke paths, list-sessions, ban behaviour,
  impersonated session shape; per-origin isolation (cookie from host A not
  valid as host B login state beyond today's semantics).
- Email-code + phone OTP: send gates (unknown email error, SMS not-sent
  reasons), 5-attempt consumption, 900 s expiry, rotate-on-resend, H4 403,
  operator TOTP gate after email-OTP.
- TOTP: enrol (otpauth URI), verify ±1 window, replay rejection as BA,
  backup code single-use, 10-fail lockout 900 s, trust-device 30 d,
  social-login gate, disable guard.
- OAuth: fake-IdP full flow (genericOAuth equivalent), google/github/facebook
  callback fixtures, account linking (unverified local + verified provider),
  social handoff consume single-use/expiry/returnTo attacks.
- Internal routes: every endpoint shape + token auth failure; membership
  checks; provisioning; role-sync; operator MFA reset.
- Abuse: rate-limit buckets per path, IP block layers, evil Origin/CSRF,
  unknown Host fail-closed, trustedOrigins registry outage behaviour.
- Cross-surface: console, tenant admin, POS, Flutter, storefront sign-in +
  get-session acceptance with Rust-issued cookies; session-expired banner
  semantics unchanged.
- Existing test suites as spec: `apps/auth-service/tests/*` (~40 files incl.
  auth-flows, email-otp, phone-otp, social-totp, rate-limits, ip-block,
  trusted-origins, staging-session-proof) — port assertions, not just names.

## 11. Cutover-last gating + rollback

1. Rust tenant/platform/worker ship first, validating via HTTP to Node auth
   (§4 Phase 1) — auth unchanged, zero identity risk.
2. Rust auth shadows on staging: mirrored read traffic (get-session,
   membership) diffed; writes only on synthetic users/DB copy.
3. Staging flip: Rust auth serves staging origins; full journey (console +
   tenant + POS + Flutter) + §10 suite green + load numbers (get-session is
   hot: p95/RPS vs Node, cache behaviour).
4. Production flip in low-traffic window, same BETTER_AUTH_SECRET + DB, Node
   auth image ready; existing cookies/sessions/passwords/TOTP keep working
   (proven §10) — no mass logout, no password reset campaign.
5. Rollback = Node auth image swap; because formats are bidirectional, rows
   written by Rust (sessions, hashes, OTPs) remain valid under Node. Any
   format that cannot be bidirectional blocks cutover until fixed.
6. Soak, then Node auth removal with the rest of Node backend cleanup.

## 12. Risks / unknowns (labeled)

- BA internal crypto formats (§9) — UNKNOWN until spike; highest risk.
- account (providerId, accountId) duplicates in live DB — owed check (schema
  comment); linking logic must tolerate today's data.
- member composite-index drift — catalog diff owed; no DDL in Rust port.
- In-memory IP/rate-limit semantics vs multi-replica future — replicate now,
  decide Redis separately.
- OAuth provider quirks (Facebook especially) + settings refresher races.
- SMS provider gaps (UmmahHostBD no docs; BulkSMSBD/Automas keys pending
  Boss) — port adapters as-is, fail-closed.
- Timestamp TZ trap (§2); email lower-casing/uniqueness collation in Postgres
  vs JS — corpus edge cases (mixed-case email login/lockout key).
- Stale-link auto-heal lesson (EcoMate-Web): credential-row-missing users
  must get distinct, healable errors — check equivalent path exists here
  (account row absent for credential provider) and corpus it.
