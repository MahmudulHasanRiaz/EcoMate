# Auth session-preservation harness — packet 50 batch F (2026-12-18)

Base packet 49 copy `ecomate-drizzle-p49` → `ecomate-drizzle-p50f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Folded/comma-joined Set-Cookie, the 48/49 F browser-jar
divergence class in header-folding form. A proxy/header folder
can join several Set-Cookie values into ONE header line; Node's
`getSetCookie()` does not split a folded line back apart
(verified on Node 24.22.1), and the harness parser classified
only the first cookie in the line:

- get-session resolved + `foo=bar; Path=/,
  __Secure-better-auth.session_token=rotated…`: ignored as a
  non-session cookie while agents that split folded headers
  store the rotated token; body resolves, replayed old cookie
  passes cleanup PASS.
- `dont_remember=false; Path=/, session_token=rotated…`:
  parser returned early on the emptied dont_remember, same drop.
- bare clearing / chunked `session_data.0` / live
  `dont_remember` segments after a comma likewise dropped;
  bare-null / sign-out success + folded live token faked
  already-dead/revoked while an untracked live session sat in
  the jar, state deleted.
- mint side: a folded token (`foo=bar; Path=/,
  session_token=…`, alone or on a non-200 sign-in) was refused
  by validation but `revocableCookies` also classified by the
  first segment, so the live mint orphaned with no self-revoke
  and no WARNING-grade revocation.

Reproduced red first (first diverging shape passed cleanup,
state deleted). BA emits one Set-Cookie header per cookie,
never a folded line (`serializeCookieValue` per cookie;
`expireCookie` clearing shape unchanged from 49 F).

Fix: `parseSessionSetCookie` scans every comma segment of the
line; a session-like segment after a comma (token/data/chunked/
dont_remember, bare or `name=value`) refuses proof. A comma
inside a non-session `Expires=Wed, 21 Oct …` value and a folded
pair of non-session cookies stay ignored. `revocableCookies`
scans every comma segment (whole-line pair kept as a candidate
for the 47 F comma-in-value mint) so a folded mint self-revokes
like a canonical one.

Runbook updated: 50 F pin in the expected-outcome paragraph +
one abort-matrix row (folded/comma-joined session cookie).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **31/31 PASS**
  TZ=UTC and TZ=Asia/Dhaka (was 30; +1 packet-50 test, 6 counted
  diverging shapes + bare-null/sign-out folded-live + 2 mint
  self-revoke shapes + Expires-comma/folded-non-session/
  canonical-clearing positive controls).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **59 pass, 0 fail** UTC and **59/0**
  Asia/Dhaka (was 58/58 in packet 49; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS. (First loop run:
  several files failed once under concurrent embedded-PG/CPU
  load from parallel batches; each re-run alone immediately
  after: PASS with the counts above, exit 0.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P50F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 49)

Packet 50 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
