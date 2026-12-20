# Auth session-preservation harness — packet 56 batch F (2026-12-18)

Base 9baf5e61 (packet 55) → copy `ecomate-drizzle-p56f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Duplicate JSON keys in counted bodies, completing the 53–55 F
JSON exactness chain. `JSON.parse` is last-wins, so a repeated
key collapsed to the exact 55 F top-level set with the passing
value before any pin saw it, while first-wins readers (some
proxies/WAFs/log pipelines) read the other value:

- `/health` `{"status":"degraded","status":"ok","db":"ok"}`;
- sign-in naming `token-other` then the real token, the escaped
  spelling `"tok\u0065n"` beside `"token"`, or a duplicated
  inner `user.id`;
- get-session with a duplicated inner `session.token`;
- sign-out `{"success":false,"success":true}`.

Every real emitter is `JSON.stringify` (BA/better-call,
`src/server.ts` `sendJson`), which can never repeat a key.
`call()` now scans the raw body text (the parsed value has
already lost the duplicates) at any depth, decoding string
escapes so an escaped key spelling still collides; key-like
text inside a string value is not a key and still passes.
Judged per caller like Clear-Site-Data (52 F): health/
get-session/sign-out refuse with state kept, a duplicate-key
mint self-revokes. Over-deep nesting (>100; real bodies ~3)
fails closed as ambiguous.

Reproduced red first (duplicate-key `/health` passed baseline;
36 pass / 1 fail).

Runbook updated: 56 F pin in the expected-outcome paragraph +
one abort-matrix row (duplicate JSON keys).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **37/37 PASS**
  (was 36; +1 packet-56 test: health/sign-in — plain, escaped
  and inner-duplicate spellings — /get-session/sign-out
  duplicate-key bodies refused with state kept / mint
  self-revoked, string-value positive control).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **65 pass, 0 fail** UTC and **65/0**
  Asia/Dhaka (was 64/64 in packet 55; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each.
  (Harness-only change, golden surface untouched. First Dhaka
  auth-drizzle attempt exited 1 with its log overwritten by
  the next file before capture, cause not established; re-run
  alone: 309 PASS exit 0. Deps were installed into the copy
  for the run — plus a temporary `apps/backend/node_modules`
  symlink so the embedded-PG harness resolves `pg` — and both
  removed after; no `node_modules` in the delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P56F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 55)

Packet 56 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
