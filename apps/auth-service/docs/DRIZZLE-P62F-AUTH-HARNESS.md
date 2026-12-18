# Auth session-preservation harness — packet 62 batch F (2026-12-18)

Base 97f763f0 (packet 61) → copy `ecomate-drizzle-p62f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit, no new
closure key.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Inner date-string canonical spelling, the level 61 F left open.
61 F pinned inner field types, with date fields pinned to a
parseable ISO instant — but `parseIsoStrict` also accepts offset,
no-millis and µs-fraction spellings of the same instant, so a body
beside the exact `{session,user}` top level, exact inner key sets
and exact field types still passed every phase with:

- sign-in `user:{...,createdAt:"2026-12-25T06:00:00.000+06:00"}` /
  `updatedAt:"2026-12-25T00:00:00Z"` (no millis) /
  `banExpires:"2026-12-25T00:00:00.000000Z"` (µs fraction);
- get-session `session:{...,expiresAt:"...+06:00"}` (same instant,
  silently normalised into state) / `createdAt` no-millis /
  `updatedAt` µs, or `user:{...,createdAt:"...+00:00"}`.

Neither adapter ever emits those spellings: Prisma `Date` and
Drizzle `timestamp(3)` date-mode both reach `JSON.stringify` as a
JS `Date`, whose only spelling is canonical `toISOString()`
(`...T...sssZ` — the form state timestamps already pin). An
offset/µs spelling is a re-encoding proxy/wrong-app body, raw-text
readers (log grep, an operator comparing `expiresAt` across the
flip) see a different string than the proof attests (the 58 F
escape class in date form), and it is exactly the TZ-form
divergence (OID-1114 / process-TZ rendering) the adapter flip must
not introduce. `hasExactFieldTypes` now requires `isCanonicalIso`
for date fields, in `getSessionRaw` (after the 60 F inner-key
check, state kept) and in `validateMint` (mint self-revokes via
the existing 44 F path). Absent/null-where-nullable stays allowed
(60/61 F subsets); present-but-non-canonically-spelled refuses
proof.

Runbook updated: 62 F pin in the expected-outcome paragraph + the
field-types abort-matrix row extended with the date-spelling form.

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **43/43 PASS**
  both TZ (was 42; +1 packet-62 test: sign-in user
  offset/no-millis/µs dates self-revoke with no state, get-session
  session/user non-canonical dates incl. `expiresAt` in `+06:00`
  form keep state with nothing signed out, canonical-date positive
  control passes baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **71 pass, 0 fail** UTC and **71/0**
  Asia/Dhaka (was 70/70 in packet 61; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file, `TMPDIR=/dev/shm`):
  session-preservation **47 checks**, auth-drizzle **309 checks**,
  Member-A prep **24 checks**, Member adjudication **19 checks**
  — UTC and Asia/Dhaka identical counts, all PASS, exit 0 each.
  (Harness-only change, golden surface untouched. Deps were
  installed into the copy for the run — auth-service install
  hoisted to the copy root, `package-lock.json`/`package.json`
  content unchanged — and removed after; no `node_modules` in
  the delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P62F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 61)

Packet 62 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
