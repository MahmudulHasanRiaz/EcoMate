# Auth session-preservation harness — packet 63 batch F (2026-12-18)

Base 2b7c73d3 (packet 62) → copy `ecomate-drizzle-p63f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit, no new
closure key.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Inner date-order coherence, the level 62 F left open. 62 F pinned
each inner date field to canonical `toISOString()` spelling, but
the instants could still order impossibly beside the exact
`{session,user}` top level, exact inner key sets, exact field
types and canonical spellings:

- sign-in `user:{...,createdAt:"2026-12-17T23:59:00.000Z",
  updatedAt:"2026-12-17T00:00:00.000Z"}` (updated a day before
  created, or by 1ms);
- get-session `session:{...,createdAt/updatedAt after
  expiresAt}`, `session.updatedAt` before `session.createdAt`,
  `session.updatedAt` after `expiresAt`, or `user.updatedAt`
  before `user.createdAt`.

No real row orders that way on either adapter: BA creates the
row with `createdAt = updatedAt = now` (Prisma
`@default(now)`/`@updatedAt`; the Drizzle schema declares no
timestamp default, BA binds the same explicit Dates), updates
only advance `updatedAt` (sliding refresh extends `expiresAt`
with it), and `expiresAt` is creation + `expiresIn`. An
impossible order is a proxy/wrong-app body — or exactly what a
swapped `createdAt`/`updatedAt` column mapping in the Drizzle
schema would emit after the flip for any row updated since
creation, which preservation must not attest as the same
session/user. New `hasCoherentDateOrder` runs after the 61/62 F
field-type check in `getSessionRaw` (session
`createdAt ≤ updatedAt ≤ expiresAt`, user
`createdAt ≤ updatedAt`; state kept) and in `validateMint`
(user chain; mint self-revokes via the existing 44 F path).
Present fields only — 60 F subsets stay allowed, and
`banExpires` is deliberately unpinned (a lapsed ban
legitimately retains a past `banExpires`).

Runbook updated: 63 F pin in the header chain + expected-outcome
paragraph, and the field-types abort-matrix row extended with
the date-ordering form. (The harness header chain also gained
the missing 62 F entry.)

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **44/44 PASS**
  both TZ (was 43; +1 packet-63 test: sign-in user
  updated-before-created incl. 1ms self-revokes with no state,
  get-session session/user impossible orderings keep state with
  nothing signed out, coherent-order positive control incl.
  `createdAt = updatedAt` and past `banExpires` passes
  baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **72 pass, 0 fail** UTC and **72/0**
  Asia/Dhaka (was 71/71 in packet 62; retire 56 + residue 0 +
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
- `apps/auth-service/docs/DRIZZLE-P63F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 62)

Packet 63 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
