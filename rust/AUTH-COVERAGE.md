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
