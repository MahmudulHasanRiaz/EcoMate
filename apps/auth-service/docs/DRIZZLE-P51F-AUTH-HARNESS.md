# Auth session-preservation harness — packet 51 batch F (2026-12-18)

Base packet 50 copy `ecomate-drizzle-p50` (75a4f34b) →
`ecomate-drizzle-p51f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

`/health` session-cookie divergence, the 48 F counted-response
class on the one response still uninspected. 48 F counted
get-session/sign-out and 49/50 F hardened the shared parser, but
`health()` never looked at `setCookie`. The real `/health`
(`src/server.ts`) sets no cookie at all, and health runs FIRST in
every phase (preflight/baseline/verify/cleanup), so a session
cookie there was silently dropped while the replayed old cookie
kept passing:

- live rotated `session_token` on /health: cleanup resolved,
  signed out the old session, PASS, state deleted — untracked
  live session left in the jar.
- clearing `session_token` (empty/Max-Age=0) on /health: a real
  browser drops the session, the harness replay still proved
  preservation/revocation for a cookie the browser no longer held.
- live `session_data`, chunked `session_data.0`, live
  `dont_remember`, whitespace-name and folded/comma-joined
  session segments on /health: likewise dropped (46/49/50 F
  shapes, uncounted surface).

Reproduced red first (first diverging shape passed cleanup,
state deleted; 31 pass / 1 fail).

Fix: `health()` runs `countedSessionCookies` on its Set-Cookie
and refuses proof on ANY session entry (live or clearing),
before any sign-in/get-session/sign-out in the phase. Non-session
cookies (incl. an Expires comma and a folded non-session pair)
and an emptied `dont_remember` stay ignored, per the 46–50 F
parser rules.

Runbook updated: 51 F pin in the expected-outcome paragraph +
one abort-matrix row (`/health` set a session cookie).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **32/32 PASS**
  TZ=UTC and TZ=Asia/Dhaka (was 31; +1 packet-51 test, 7 counted
  diverging shapes on cleanup + baseline no-mint shape +
  non-session/emptied-dont_remember positive controls).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **60 pass, 0 fail** UTC and **60/0**
  Asia/Dhaka (was 59/59 in packet 50; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each.
  (First golden loop used a workspace TMPDIR whose 0770 parent
  blocked the nobody-run initdb, status 126; re-run with the
  default /tmp datadir: all PASS as above. Harness-only change,
  golden surface untouched.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P51F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 50)

Packet 51 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
