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

## Wave 17 lane A (OAuth / handoffs / change-email)

Evidence: BA 1.7.30 + @better-auth/core 1.7.30 dist read directly
(`api/routes/sign-in|callback|update-user`, `oauth2/state`,
`state`, `oauth2/link-account`, `social-providers/{google,
facebook,github}`, `oauth2/create-authorization-url`,
`validate-authorization-code`, `token-endpoint-auth`) + Node main
`social-handoff.ts`, `impersonation-handoff.ts`, `server.ts`,
`config.ts`, `auth-options.ts`, `database/service-tables.ts`
(fetched via GitHub connector, lane evidence in `wave17-auth/node/`,
exclude from integration).

### Implemented

- POST /sign-in/social — google/github/facebook (EcoMate configures
  all three; empty id/secret = 404 PROVIDER_NOT_FOUND, named
  divergence from BA's CLIENT_ID_AND_SECRET_REQUIRED 500).
  Database state strategy: signed `better-auth.state` cookie
  300 s, `auth-state:{state}` verification row, stateData JSON
  {callbackURL, codeVerifier(128), errorURL?, newUserURL?,
  expiresAt ms +600k, requestSignUp?, oauthState}, PKCE S256
  (facebook: BA does not forward verifier → no challenge, parity).
  Authorization URL param order/scopes/reserved-param drop per BA
  dist; google include_granted_scopes=true. `{url, redirect}` +
  Location unless disableRedirect. Callback-URL trust checks +
  rate 100/60s + AUTH_SOCIAL_TOTP_STRICT loginHint gate (403
  TWO_FACTOR_REQUIRED, server.ts verbatim). Google idToken branch:
  RS256 vs Google JWKS (rsa =0.10.0 pkcs1v15, ≥2048-bit modulus),
  iss/aud/exp/iat max-age 1h/nonce; other providers 404
  ID_TOKEN_NOT_SUPPORTED.
- GET /callback/{provider} — state parse (row consumed atomically
  DELETE..RETURNING, cookie match, expiry; errors redirect
  state_mismatch/state_not_found/state_invalid), provider error
  passthrough + error_description, no_code,
  oauth_provider_not_found, token exchange (client_secret_post,
  no-redirect client, secrets never logged), userinfo (google
  id_token claims + iss/aud/exp pin; facebook debug_token
  app-binding + /me id match, emailVerified false parity; github
  /user + /user/emails primary/verified), email_not_found,
  account linking (existing account → token refresh + verified
  flip; email match → link only on provider-verified email,
  requireLocalEmailVerified false, else account_not_linked;
  new user+account tx, platformRole never written), Q11 social
  TOTP gate (challenge + attempts rows, trust-device honoured,
  stale session cookies cleared, redirect error=TWO_FACTOR_REQUIRED
  → /social/error → /auth/two-factor), session + redirect to
  callbackURL/newUserURL. Banned user → unable_to_create_session
  (BA shape unpinned, corpus owed).
- Social handoff: GET /social/landing (validateReturnTo allowlist:
  https only, no userinfo/code/token params, central-host reject
  except app marker, login paths only, console allowlist sentinel
  `platform`, registry tenant lookup; no session →
  error=social_failed; mint hashed code TTL clamp 60–900;
  app → ecomate://auth/social?code=), GET /social/error
  (TWO_FACTOR_REQUIRED → 2FA page, sanitized error, app scheme),
  GET /social/consume (atomic claim, host-of-org proof A slug /
  B registry fail-closed, banned check, activeOrganizationId only
  for members, fresh 7d session, failures → validated rt or
  /admin/sign-in?error=social_failed, code burned on claim),
  POST /social/app-exchange (app codes only, signed token +
  cookieName + user, Set-Cookie too). Rate 20/60s on
  landing/consume/app-exchange.
- GET /impersonation/consume — atomic claim, target exists +
  not banned + owner member, admin session decrypt
  (symmetric versioned) + live + owner match, host proof
  (strict slug / registry; unconfigured registry warning-accept
  dev parity), dontRememberMe session TTL clamp 60–3600 with
  impersonatedBy + activeOrganizationId, admin_session signed
  cookie, best-effort platform callback, redirect /admin/;
  every failure → /admin/sign-in?error=impersonation_failed.
- Central pages: GET /auth/social/start (provider + rt validated,
  same-origin fetch page), GET /auth/social/app-return (302
  ecomate://auth/social?error=cancelled), GET /auth/two-factor
  (verify-totp then landing). Functional ports; bilingual
  styling parity with social-pages.ts is a named gap.
- POST /change-email — EcoMate does NOT enable changeEmail
  (auth-options), so parity answer is 400 CHANGE_EMAIL_DISABLED
  after sensitive-session + callbackURL checks. Enabled flow
  implemented behind `change_email_enabled` (default false, no
  env invented): same-email 400, existing-email anti-enumeration
  {status:true} no mail, verification-token mail to new address
  (sendChangeEmailConfirmation unset parity), verify legs already
  in signup.rs.
- Registry client now retains per-tenant host sets + domain
  bases (tenant_id_for_host / hosts_for_tenant /
  primary_base_domain); config gains social creds (Debug
  redacted), console hosts, tenant primary domain, handoff TTLs,
  social TOTP strict, trusted proxies.

### Remaining gaps

1. No live DB/provider proof (SQL compile/unit only; no live
   provider calls made). Account/handoff column shapes from
   AUTH-DESIGN §2 + service-tables.ts; verify vs DDL at staging.
2. OAuth settings loader/refresher (platform settings override
   env, boot retry) not ported — env creds only.
3. Audit IP uses last-XFF client_ip, not Node forwardedClientIp
   trusted-proxy walk (config parsed, walk corpus-owed).
4. Start/2FA pages: functional, not pixel/i18n parity.
5. link-social-account endpoint, get-access-token/refresh-token,
   account-info/list-accounts: still fallback 501.
6. New dep rsa =0.10.0 (pkcs1v15) — deny/audit owed at
   integration. Cargo.lock changes.

## Wave 27 lane A (account endpoints)

Evidence: BA 1.7.30 + @better-auth/core 1.7.30 dist read directly
via npm tarballs (`api/routes/account.mjs`, `callback.mjs`,
`oauth2/link-account.mjs`, `oauth2/state.mjs`,
`oauth2/refresh-access-token.mjs`, `crypto/purpose.mjs`,
`social-providers/{google,github,facebook}.mjs`, error codes,
account schema) + EcoMate auth-options from `wave17-auth/node/`
(accountLinking enabled, requireLocalEmailVerified false;
allowDifferentEmails/allowUnlinkingAll/trustedProviders/
storeAccountCookie/encryptOAuthTokens unset).

### Implemented

- POST /link-social (BA path; client name linkSocialAccount) —
  sensitive (authoritative DB) session. Redirect leg: database
  state with `link{userId,email,encryptedSessionToken}`
  (HKDF-SHA256 purpose key `oauth-link-session-token`, `$ba$`
  envelope when BETTER_AUTH_SECRETS set, golden vector tested),
  additionalData merged under state keys, reserved
  additionalParams rejected 400 VALIDATION_ERROR (BA zod),
  `{url,redirect}` + Location + state cookie. idToken leg
  (Google): already-linked-to-self → token update
  `{url:"",status:true,redirect:false}`; linked to another user
  → 409 SOCIAL_ACCOUNT_ALREADY_LINKED; unverified provider email
  → 401 LINKING_NOT_ALLOWED; different email → 401
  LINKING_DIFFERENT_EMAILS_NOT_ALLOWED; create failure → 417
  LINKING_FAILED. Empty-credential provider → 404
  PROVIDER_NOT_FOUND (same named divergence as sign-in/social).
- Callback link leg: starting session must still be live
  (decrypt + DB + owner + expiry), provider-verified email,
  email must match link email; existing own account → token
  update + scope merge; another user's → redirect
  `error=account_already_linked_to_different_user`; failures
  `unable_to_link_account` / `email_does_not_match`; success
  redirects to callbackURL, no new session minted.
- GET /list-accounts — session user's accounts, token fields and
  password stripped (parseAccountOutput parity), `scope`
  replaced by `scopes[]`.
- POST /unlink-account — fresh session (freshAge 1d → 403
  SESSION_NOT_FRESH), last account → 400
  FAILED_TO_UNLINK_LAST_ACCOUNT, unknown/other-user id → 400
  ACCOUNT_NOT_FOUND, delete scoped to owner, `{status:true}`.
- POST /get-access-token — session user always wins over body
  userId (HTTP caller without session → 401); account resolved
  only among own accounts; refresh+persist when expiry within
  5 s and refresh token present; `{accessToken,
  accessTokenExpiresAt?, scopes, idToken?}`. Unknown provider
  (incl. credential) → 400 PROVIDER_NOT_SUPPORTED; refresh
  failure → 400 FAILED_TO_GET_ACCESS_TOKEN.
- POST /refresh-token — forced refresh (grant_type=refresh_token,
  client_secret_post), persist (scope intentionally not
  overwritten), `{accessToken, refreshToken,
  accessTokenExpiresAt?, refreshTokenExpiresAt?, scope?,
  idToken?, providerId, accountId}`; missing refresh token →
  400 REFRESH_TOKEN_NOT_FOUND; failure → 400
  FAILED_TO_REFRESH_ACCESS_TOKEN. All EcoMate providers support
  refresh in BA dist, so TOKEN_REFRESH_NOT_SUPPORTED unreachable.
- GET /account-info?accountId= — valid-token resolution shared
  with get-access-token, then provider getUserInfo raw
  `{user,data}` + `account{id,providerId,accountId}`;
  unconfigured provider → 400 PROVIDER_NOT_CONFIGURED; empty
  access token → 400 ACCESS_TOKEN_NOT_FOUND; provider null →
  401 FAILED_TO_GET_USER_INFO. Facebook debug_token app-binding
  kept; Google/Facebook-JWT decode-without-verify is BA parity.
- useAccountCookie selection → 400 ACCOUNT_NOT_FOUND
  (storeAccountCookie unset, BA parity). Selection union
  violations → 400 VALIDATION_ERROR. Tokens/secrets never
  logged; FullAccountRow Debug redacts token fields.

### Remaining gaps

1. No live DB/provider proof (SQL compile/unit only); account
   column shapes from BA schema + AUTH-DESIGN §2, verify vs DDL
   at staging. findAccounts order is adapter-defined in BA;
   oldest-first chosen here.
2. Facebook idToken link leg → 404 ID_TOKEN_NOT_SUPPORTED here,
   but BA 1.7.30 facebook declares an idToken config (supported
   in Node) — same gap as sign-in/social wave 17.
3. updateUserInfoOnLink unset in EcoMate → not ported (no-op
   parity). Account-cookie (storeAccountCookie) flows not
   ported (unset). encryptOAuthTokens unset → plaintext parity.
4. Validation-error body shape for zod failures is provisional
   (400 VALIDATION_ERROR); corpus from Node responses owed.
   list-accounts uses DB session (stricter than BA cookie-cache
   sessionMiddleware), consistent with existing handlers.
5. Rate limits: default BA rule 100/60s applied per path
   (no customRules entries for these paths in auth-options).

## Wave 27 lane B (two-factor OTP + admin plugin)

Evidence: BA 1.7.30 dist `plugins/two-factor/otp/index.mjs`,
`plugins/admin/{routes,admin,has-permission,error-codes}.mjs`,
`plugins/access/access.mjs`; AUTH-DESIGN §5; wave17
`node/auth-options.ts` + `node/server.ts` Q7 edge gate.

- POST /two-factor/send-otp: otpOptions unset in EcoMate → parity
  400 `OTP_NOT_CONFIGURED` / "otp isn't configured" before any
  session check (no row written, nothing sent).
- POST /two-factor/verify-otp: BA has no otpOptions gate here —
  full leg implemented (session/challenge resolve, sign-in
  lockout, consume `2fa-otp-{key}`, 5-attempt counter restore,
  plain-storeOTP compare, enrolment session-replace, shared
  valid()). EcoMate parity answer today is 400 `OTP_HAS_EXPIRED`
  (send never issues a row).
- Admin plugin service fns (in-process `auth.api.*` equivalents):
  list-users, get-user, set-role, ban-user, unban-user,
  impersonate-user, stop-impersonating, remove-user,
  list-user-sessions, revoke-user-session, revoke-user-sessions,
  set-user-password, create-user, update-user, has-permission.
  Roles: operator = only `user:impersonate`, user = nothing,
  `admin` undefined (fail-closed, cannot be set either),
  adminUserIds never set, defaultRole `user`, adminRoles
  `['operator']` (operator targets cannot be impersonated).
- HTTP parity: raw `/admin/*` edge-blocked 404
  `{error:"not_found"}` except POST /admin/stop-impersonating
  (Node server.ts Q7) — handlers wired behind the gate.

### Remaining gaps

1. No live DB proof (SQL compile/unit only); list-users filter
   value typing is text/bool-cast based, corpus-owed.
2. BA fromStatus message-only error bodies (stop-impersonating,
   has-permission 400s) carry a status-name `code` here, matching
   the existing Rust UNAUTHORIZED convention — corpus check owed.
3. update-user/create-user unknown `data` keys ignored (BA
   adapter may error); platformRole stripped per databaseHooks.

## Wave 27 lane C (organization writes)
18 org routes: create parity 403 (allowUserToCreateOrganization false),
update/delete/check-slug, member remove/role/leave/list/get-active,
invite/accept/reject/cancel/list invitations (48h, membershipLimit),
dynamic roles CRUD, has-permission. Owner protections, access matrix
owner/admin/staff verbatim. No live DB proof.
