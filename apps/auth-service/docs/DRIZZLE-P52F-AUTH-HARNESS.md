# Auth session-preservation harness — packet 52 batch F (2026-12-18)

Base packet 51 (`a4cba36b`) → copy `ecomate-drizzle-p52f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Clear-Site-Data cookies divergence, the 47/48/51 F browser-jar
class in header form. Set-Cookie was fully counted on every
response (48–51 F), but `Clear-Site-Data: "cookies"` (or `"*"`)
makes a browser delete every cookie for the origin with no
Set-Cookie at all, while the harness fetch ignores the header
and replays the saved cookie from state. The real auth service
never sends it (no `src/` emitter):

- on `/health` (runs first in every phase): browser session
  wiped before the counted responses, replay still passes —
  cleanup could PASS and delete state for a session the browser
  no longer held (51 F, header form).
- on get-session resolved: body proves a session the browser
  just dropped (47 F clearing shape); on bare-null, the tamper
  control would clear the REAL cookie origin-wide while the
  replay passes, and cleanup would delete state as already-dead
  on a header no real emitter sends.
- on sign-in: whether the browser stores the mint or the wipe
  lands after it is not pinned; the mint was kept and state
  written for a cookie a browser may have just deleted.

Reproduced red first (first `/health` shape passed cleanup,
state deleted; 32 pass / 1 fail).

Fix: `call()` parses the header (spec-quoted tokens, unquoted/
single-quoted refused too, fail closed) into
`clearSiteDataCookies`; `health()` and `getSessionRaw()` refuse
proof with state kept, `signIn()` treats it like a
non-200/non-JSON mint and self-revokes before propagating.
Cache/storage-only values never touch cookies and stay ignored;
sign-out is the one counted response whose job is clearing, so
Clear-Site-Data there stays allowed and revocation is still
proven by the bare-null read after it (positive controls pin
both).

Runbook updated: 52 F pin in the expected-outcome paragraph +
one abort-matrix row (Clear-Site-Data cookies header).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **33/33 PASS**
  TZ=UTC (was 32; +1 packet-52 test: `/health` `"cookies"` +
  `"cache", "*"` shapes, get-session resolved + bare-null
  shapes, sign-in mint self-revoke shape, cache/storage +
  sign-out-clearing positive controls).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **61 pass, 0 fail** UTC and **61/0**
  Asia/Dhaka (was 60/60 in packet 51; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each.
  (Harness-only change, golden surface untouched. Deps were
  symlinked from the packet-51f copy for the run and removed
  after; no `node_modules` in the delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P52F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 51)

Packet 52 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
