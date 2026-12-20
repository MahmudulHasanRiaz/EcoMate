# Auth session-preservation harness — packet 49 batch F (2026-12-18)

Base packet 48 copy `ecomate-drizzle-p48` → `ecomate-drizzle-p49f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Set-Cookie parser differential, the 48 F browser-jar divergence
class in raw-form shape. RFC 6265bis: a browser trims
leading/trailing WSP from the cookie name and treats a bare name
(no `=`) as that name with an empty value. The harness parser
classified on the raw bytes (`eq<=0` dropped; exact-name regex on
the untrimmed name), so every non-canonical session-cookie form
was silently ignored while a real browser honoured it:

- get-session resolved + `session_token =rotated…` (space/tab
  before `=`): browser jar rotates to an untracked token, body
  resolves, replayed old cookie passes cleanup PASS.
- get-session resolved + bare `session_token; Max-Age=0`:
  browser clears the cookie the proof just counted as preserved.
- bare-null / sign-out success + live `session_token =rotated…`:
  already-dead/revoked faked while the browser holds a live
  untracked session, state deleted.
- live `dont_remember =true`, bare/space `session_data(.0)`
  likewise dropped.
- mint side: a whitespace-name token (alone, second after a
  canonical token, or on a non-200 sign-in) was neither kept nor
  self-revoked (`revocableCookies` missed it too) — orphaned
  live session, no WARNING.

Reproduced red first (5 counted shapes passed cleanup, state
deleted). Grounded in pinned BA 1.7.30: better-call
`serializeCookieValue` only ever emits canonical `name=value`;
`expireCookie` emits `name=; Max-Age=0` — never whitespace/bare.

Fix: `parseSessionSetCookie` classifies by the browser-stored
(trimmed) name; a session-like cookie (token/data/chunked/
dont_remember) in non-canonical form (`eq<=0` or raw name !=
trimmed name) refuses proof. Non-session cookies in any form
stay ignored. `revocableCookies` canonicalizes a whitespace-name
token pair so such a mint self-revokes like a canonical one
(bare name = empty-value clearing, nothing to revoke).

Runbook updated: 49 F pin in the expected-outcome paragraph +
one abort-matrix row (non-canonical session cookie).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **30/30 PASS**
  TZ=UTC and TZ=Asia/Dhaka (was 29; +1 packet-49 test, 6 counted
  diverging shapes + bare-null/sign-out live-set + 3 mint
  self-revoke shapes + canonical-clearing/non-session positive
  controls).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **58 pass, 0 fail** UTC and **58/0**
  Asia/Dhaka (was 57/57 in packet 48; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS. (First UTC loop run:
  auth-drizzle + adjudication each failed once while a concurrent
  `tsc` competed for CPU during embedded-PG boot; both re-run
  alone immediately after: PASS 309 / PASS 19, exit 0.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P49F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 48)

Packet 49 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
