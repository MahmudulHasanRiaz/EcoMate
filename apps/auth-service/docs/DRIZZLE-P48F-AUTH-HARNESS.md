# Auth session-preservation harness — packet 48 batch F (2026-12-18)

Base packet 47 (`f9516aa4`), copy `ecomate-drizzle-p48f`. All 7 auth
closures flag OFF, residue pin 0 (re-pinned green inside the unit
set: scripts-retire 56 + residue p38f + flags + prep). **No push,
no flag ON, no live DB/DDL, staging/production untouched, no
shared registry/env/compose/portainer edit.** Harness is
operator-side prep only; OFF = exact Prisma behaviour unchanged
(no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Grounded in pinned BA 1.7.30 (`better-auth/dist/api/routes/
session.mjs` + `cookies/index.mjs`): get-session re-sets
`session_data` on every DB-forced read (`setCookieCache`,
Max-Age=300) and, on sliding refresh, re-sets `session_token`
with the SAME value (`setSessionCookie`, Max-Age=expiresIn);
bare-null/sign-out only clear (`deleteSessionCookie`). 47 F
refused a get-session that resolves while CLEARING the cookie,
but every LIVE divergence passed: a rotated `session_token`
value, a short-lived (Max-Age=60) or Path-scoped (`Path=/api`,
coexists in the jar and is sent first to `/api/...`) re-set, a
live `dont_remember`, a chunked or duplicate `session_data`, or
a wrong-lifetime cache cookie — the body resolved, the harness
replayed the old cookie and printed PASS while a real browser
held a different session. Bare-null or sign-out success setting
a LIVE session cookie likewise faked already-dead/revoked while
the browser held an untracked live session (cleanup deleted
state). Reproduced red first (rotated token passed cleanup).

Fix: one shared Set-Cookie parser/pin (`parseSessionSetCookie` +
`pinSessionCookieAttrs`, the exact 45/46/47 F mint rules and
error precedence) now also validates every session cookie a
counted response sets (`countedSessionCookies`):

1. get-session resolved: clearing refused (47 F, kept); live
   `session_token` must be the exact replayed pair; live
   `session_data` may refresh value but name/prefix/attrs/
   300s lifetime pinned; live `dont_remember`, chunked,
   duplicate, Domain-scoped, unknown-attr entries refuse.
2. get-session bare-null: only clearing entries allowed; a
   live session cookie set alongside refuses, state kept.
3. sign-out success: only clearing/absent allowed; a live
   session cookie set alongside refuses, state kept (the
   bare-null check only proves the OLD cookie dead).

BA's real refresh shape (same token pair + fresh 300s
session_data) is a positive control and still passes.

Runbook updated: 48 F pins in the expected-outcome paragraph +
one abort-matrix row (counted-response cookie divergence).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **29/29 PASS**
  TZ=UTC and TZ=Asia/Dhaka (was 28; +1 packet-48 test, 10
  diverging shapes + positive control).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **57 pass, 0 fail** UTC and **57/0**
  Asia/Dhaka (was 56/56 in packet 47; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS.
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P48F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 47)

Packet 48 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
