# Auth service — wave 6 lane A coverage

Evidence: AUTH-DESIGN.md, AUTH-FORMATS.md, Node main `69d487c`
auth-options.ts / server.ts / lockout.ts / internal-routes.ts read
directly. Config variants CONFIRMED from auth-options: email OTP
`storeOTP: "encrypted"`, `storeBackupCodes: "encrypted"`, OTP 6/900s/
5 attempts, session 7d/updateAge 1d/freshAge 1d/cookieCache compact
300s, reset TTL 900s + revoke-all, requireEmailVerification false.

## Implemented

- Issuance: scrypt hash (golden vector), symmetric encrypt (golden
  vector), generateId/generateRandomString/OTP (rejection sampling),
  bcrypt `$2*` verify dispatch, UTF-16 password bounds 8–128.
- POST /api/better-auth/sign-in/email — lockout pre-check (429
  ACCOUNT_LOCKED + Retry-After, server.ts verbatim), IP bucket
  10/60s→15min, scrypt/bcrypt verify on bounded blocking pool
  (semaphore 8), ban gate, lockout record/clear (4th locks 15min),
  twoFactor gate → challenge cookie + `{twoFactorRedirect:true}`,
  trust-device honoured, session+cookieCache cookies.
- GET /get-session — cookieCache compact verify (raw key-order
  preserving), disableCookieCache, DB resolve, sliding refresh at
  updateAge, expiry delete, ban → null, JSON null when no session.
- POST /sign-out, GET /list-sessions, revoke-session(s)/
  revoke-other-sessions.
- Organization reads: list, get-full-organization (member gate),
  set-active.
- Email OTP: send (USER_NOT_FOUND enumerable by design), sign-in
  (encrypted store, attempts write-back, H4 unverified+account 403,
  operator-only TOTP gate), forget-password OTP reset.
- Phone OTP: BD validator, silent not-sent gates, plaintext store,
  verify + attempts, mark verified.
- Password reset: request (no enumeration), reset (token consume,
  scrypt hash, revoke all sessions).
- Internal: GET /internal/membership `{role}`, /internal/memberships
  `{members:[{userId,role}]}` — timing-safe token, Node error shapes.
- BA per-path rate limits (customRules table) + IP MFA bucket type.
- Bin: fail-closed boot, AUTH_PORT 4200, /health, graceful SIGTERM.

## Honest 501 (registered, not fake)

sign-up/email, sign-in/social (OAuth), two-factor verify/enable,
send-verification-email, all other BA paths (fallback).

## Gaps / unknowns

1. No live DB proof — SQL compile/unit only; column shapes from
   AUTH-DESIGN §2, verify vs DDL at staging golden pass. Timestamp
   TZ round-trip owed.
2. Mail/SMS seams log-only; SMTP templates + platform SMS relay
   wiring owed. Phone send gate tenant-membership leg not ported
   (user-exists only).
3. H4 403 exact message + BA error catalogue (INVALID_OTP etc.)
   provisional — corpus from Node responses owed.
4. get-session/sign-in user JSON field set provisional vs BA
   (additionalFields/platformRole inclusion) — golden diff owed.
5. Origin/CSRF check, trustedOrigins registry, dynamic baseURL
   fail-closed not ported (host handling is proxy/config lane).
6. Client-IP trusted-proxy walk simplified (last XFF entry).
7. Two-factor verify/enrol/backup, OAuth + social/impersonation
   handoffs, admin plugin, invitations, org writes: not started.
8. Internal routes beyond membership(s): users/role-sync/provision/
   impersonation/MFA reset not ported.
9. New deps bcrypt =0.19.3, rand =0.9.5, async-trait =0.1.92 —
   cargo deny/audit check owed at integration.
10. Rate-limit window is fixed-minute (BA storage semantics
    unpinned, AUTH-FORMATS §8.3).

## Verification

fmt clean; clippy -p ecomate-auth -p auth --all-targets -D warnings
exit 0; test -p ecomate-auth 16 passed (8 format golden + 8 new:
issuance vectors, bcrypt, cookie/cache round-trip, lockout/IP/rate,
phone/config, iso). Smoke: no-env boot exit 1; dummy-env /health
200, get-session null, internal membership 401 without/with wrong
token, SIGTERM drain.

## Wave 7 lane C (auth remainder)

Evidence: BA 1.7.30 dist read directly (`api/routes/sign-up`,
`api/routes/email-verification`, `crypto/jwt`,
`api/middlewares/origin-check`, `auth/trusted-origins`,
`plugins/two-factor/*`, `oauth2/state`, `state`) + Node main
`69d487c` auth-options/config/tenant-registry/server/social-handoff.

### Implemented

- POST /sign-up/email — zod email gate, password bounds (UTF-16
  8–128, PASSWORD_TOO_SHORT/LONG), duplicate 422
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL (requireEmailVerification
  false + autoSignIn unset), hash-before-create, user+credential tx,
  platformRole never client-settable, auto sign-in session, no
  verification mail on sign-up (sendOnSignUp unset), form-CSRF +
  callbackURL trust checks, rate 10/60s.
- POST /send-verification-email — session leg EMAIL_MISMATCH /
  EMAIL_ALREADY_VERIFIED; anonymous leg always `{status:true}` with
  500 ms floor, mail only for existing unverified user, rate 3/60s.
- GET /verify-email — HS256 JWT pinned (header `{"alg":"HS256"}`,
  payload email/updateTo/userId/requestType/iat/exp, raw secret key,
  24 h TTL, golden vector), TOKEN_EXPIRED vs INVALID_TOKEN,
  callbackURL origin check + `?error=<code>` redirects, plain
  verify, change-email confirmation→verification two-step + legacy
  updateTo leg, no auto sign-in (unset in EcoMate).
- Two-factor: enable (session+password, unverified row, verified
  row → TOTP_ALREADY_ENABLED, method otp → OTP_NOT_CONFIGURED,
  otpauth URI issuer EcoMate, backup codes returned), disable
  (password, SUPERADMIN_MFA_DISABLE_FORBIDDEN guard, row delete,
  trust-device revoke), get-totp-uri, generate-backup-codes,
  verify-totp + verify-backup-code (challenge cookie or session,
  5 attempts/challenge atomic consume/rearm, account lockout
  10/900s with lazy unlock, backup CAS single-use 409, trustDevice
  issuance, dont_remember honoured, enrolment verify flips
  verified + twoFactorEnabled). Plugin rate rule 3/10s on
  /two-factor/* + per-IP MFA bucket 10/600s.
- Origin/CSRF/trustedOrigins: global middleware (non-GET + cookie →
  trusted Origin/Referer or 403 INVALID_ORIGIN /
  MISSING_OR_NULL_ORIGIN), form-CSRF (cross-site navigation block,
  forced validation with Sec-Fetch/Origin), callbackURL family
  validation (safe relative paths), trusted = allowedHosts patterns
  ∪ AUTH_TRUSTED_HOSTS ∪ live tenant registry (60 s cache, last-good,
  slug derivation, reserved slugs). Dynamic baseURL host gate:
  unknown Host → 500 `{error:"auth_handler_error"}`.
- Config: AUTH_ALLOWED_HOSTS / AUTH_TRUSTED_HOSTS defaults verbatim,
  AUTH_BASE_PROTOCOL, AUTH_PLATFORM_API_URL.
- Fixes to wave 6: trust-device verification identifier was
  double-prefixed (cookie carries full `trust-device-…`, now looked
  up verbatim); two-factor challenge now writes the attempts row and
  returns `twoFactorMethods`; dontRememberMe sessions expire in 1 d
  with session cookies + signed dont_remember (was 7 d + Max-Age=0);
  list-sessions strips raw tokens (server.ts shaping).

### OAuth / handoffs — formats pinned, flow NOT implemented

- State: database strategy default; state=generateRandomString(32),
  signed `better-auth.state` cookie 300 s, verification identifier
  `auth-state:{state}`, JSON stateData {callbackURL, codeVerifier
  (generateRandomString(128)), errorURL?, newUserURL?, link?,
  expiresAt ms +600k, requestSignUp?, idTokenNonce?, oauthState},
  row expiry +600 s; PKCE S256; callback state errors redirect
  `?error=state_mismatch|state_not_found|state_invalid`.
  Helpers + RFC 7636 vector in `formats/oauth.rs`.
- Handoff codes (social + impersonation): 32 random bytes hex,
  SHA-256 hex at rest, shape `^[0-9a-f]{64}$`; helpers in
  `formats/oauth.rs`. Consume/landing/app-exchange endpoints and
  provider token exchange/userinfo/account-linking remain honest
  501 (`/sign-in/social`, `/callback/{provider}` registered).

### Remaining gaps

1. No live DB proof (all SQL compile/unit only); twoFactor table
   column shapes from AUTH-DESIGN §2, verify vs DDL at staging.
2. OAuth provider flow + social/impersonation handoff endpoints not
   implemented (formats pinned above).
3. Two-factor OTP method (send-otp/verify-otp) 501 — otpOptions
   unset in EcoMate, so Node also cannot serve it; error shape
   parity unpinned.
4. Mail seam still log-only; verification/reset mail goes through
   platform relay in Node (mailer.ts) — wiring owed. Verification
   URL base uses AUTH_PUBLIC_URL; Node builds from dynamic baseURL
   (request host) — corpus check owed.
5. Origin check: callbackURL validation runs in handlers that
   accept one, not as a body-reading global middleware; BA also
   validates on endpoints not yet ported. Registry refresh is
   lazy-on-request (Node also timers it for allowedHosts sync;
   Rust host gate consults registry directly, so no sync needed).
6. get-totp-uri for base32-imported secrets returns stored-form
   secret in URI (BA passes decrypted string through) — corpus.
7. Backup-code 409 body code `CONFLICT` provisional (BA fromStatus
   message-only). Sign-up additionalFields beyond platformRole
   ignored. `change-email` request endpoint itself not ported
   (verify legs are).
8. New dep: reqwest (workspace pin) for registry fetch;
   deny/audit owed at integration. Cargo.lock will change.
