# Auth session-preservation harness — packet 60 batch F (2026-12-18)

Base f2984ef4 (packet 59) → copy `ecomate-drizzle-p60f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Inner session/user key exactness, the level 55 F explicitly left
open. 55 F pinned every counted body's exact top-level key set,
so a smuggled adapter attestation beside `/health`'s
`{status,db}` refused — but the same smuggle one level down
passed every phase:

- get-session `{session:{...,adapter:'drizzle'},user:{...}}`
  or `user:{...,isAdmin:true}` / `session:{...,password:'x'}`
  beside the exact `{session,user}` top level;
- a sign-in mint whose `user` carries `adapter`/`isAdmin`/
  `password` beside the matching id/email.

BA 1.7.30 `parseSessionOutput`/`parseUserOutput` only strip
`returned:false` fields (`filterOutputFields` in
`@better-auth/core`), so the real inner keys are exactly the
adapter row's scalar fields: core + auth-options
`additionalFields` (`platformRole`) + the registered plugins'
schema fields (organization `activeOrganizationId`, admin
`impersonatedBy`/`role`/`banned`/`banReason`/`banExpires`,
twoFactor `twoFactorEnabled`, phoneNumber `phoneNumber`/
`phoneNumberVerified`) — the prisma `User`/`Session` models.
`SESSION_OUTPUT_KEYS`/`USER_OUTPUT_KEYS` + `hasOnlyKeys` pin
that set in `getSessionRaw` (after the 55 F exact-top-level
check, state kept) and in `validateMint` (mint self-revokes via
the existing 44 F path). Subsets stay allowed — optional fields
may be absent/null per row. A smuggle on the mint's own
get-session kills the mint via the fallback sign-out with
revocation unproven (the counted read itself is the fake), as
before.

Reproduced red first (sign-in user smuggling `adapter` passed
baseline; 40 pass / 1 fail).

Runbook updated: 60 F pin in the expected-outcome paragraph
(replacing the "inner fields stay open" note) + one abort-matrix
row (fields outside the BA output shape).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **41/41 PASS**
  both TZ (was 40; +1 packet-60 test: sign-in user
  adapter/isAdmin/password smuggles self-revoke with no state,
  get-session session/user smuggles keep state with nothing
  signed out, mint-time get-session smuggle fallback-kills the
  mint, full real row shape passes baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **69 pass, 0 fail** UTC and **69/0**
  Asia/Dhaka (was 68/68 in packet 59; retire 56 + residue 0 +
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
- `apps/auth-service/docs/DRIZZLE-P60F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 59)

Packet 60 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
