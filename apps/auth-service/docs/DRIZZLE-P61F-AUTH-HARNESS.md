# Auth session-preservation harness — packet 61 batch F (2026-12-18)

Base 2035ae69 (packet 60) → copy `ecomate-drizzle-p61f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Inner session/user field-type exactness, the level 60 F left
open. 60 F pinned which inner keys may appear; the values were
still open, so a body beside the exact `{session,user}` top
level and exact inner key sets still passed every phase with:

- sign-in `user:{...,emailVerified:"true"}` /
  `banned:"false"` (truthy string) /
  `platformRole:["superadmin"]` / `createdAt:123` /
  `image:42` / `phoneNumberVerified:null`;
- get-session `session:{...,createdAt:"Dec 18 2026"}` /
  `ipAddress:{}` / `id:7`, or `user:{...,twoFactorEnabled:0}`
  / `banExpires:"tomorrow"` / `name:null`.

Any consumer reading those fields by truthiness/type sees a
different user/session than the proof attests (the 56–58 F
reader-disagreement class, value side). The real types are the
prisma `User`/`Session` column types: String / Boolean /
DateTime (JSON-serialized ISO instant — the same contract
`expiresAt` was already pinned to), null only where the column
is nullable. `SESSION_FIELD_TYPES`/`USER_FIELD_TYPES` +
`hasExactFieldTypes` pin that in `getSessionRaw` (after the
60 F inner-key check, state kept) and in `validateMint` (mint
self-revokes via the existing 44 F path). Absent stays allowed
(60 F subsets); present-but-wrong-typed refuses proof.

Runbook updated: 61 F pin in the expected-outcome paragraph +
one abort-matrix row (field types outside the BA output shape).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **42/42 PASS**
  both TZ (was 41; +1 packet-61 test: sign-in user
  wrong-typed fields self-revoke with no state, get-session
  session/user wrong-typed fields keep state with nothing
  signed out, nullable-as-null + ISO `banExpires` positive
  control passes baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **70 pass, 0 fail** UTC and **70/0**
  Asia/Dhaka (was 69/69 in packet 60; retire 56 + residue 0 +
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
- `apps/auth-service/docs/DRIZZLE-P61F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 60)

Packet 61 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
