# Auth session-preservation harness — packet 66 batch F (2026-12-18)

Base packet 65 (ed0aebe9) → copy `ecomate-drizzle-p66f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit, no new
closure key.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Identity-string exactness, the level 65 F left open. 61 F pinned
the inner values to the column types, but an identity field could
still be a string no row holds beside the exact `{session,user}`
top level, exact inner key sets, exact field types, canonical
spellings, internal/cross ordering and lifetime span:

- get-session `session:{id:""}`, `activeOrganizationId:""`,
  `impersonatedBy:"  "/"admin-1 "`, or a whitespace-padded
  `user.id`/`session.userId` beside a subset missing the other
  (empty `user.id` already refused as unresolved and a padded
  `user.id` beside `session.userId` as 45 F mixed identity).

No real row carries those on either adapter: BA `generateId` ids
and the user/org row ids `activeOrganizationId`/`impersonatedBy`
reference are non-empty and unpadded, and the nullable pair is
null-or-a-real-id, never `""`. An empty/padded identity is a
proxy/wrong-app body — or exactly what a column mapping
defaulting a missing join value to `""` instead of null in the
Drizzle schema would emit after the flip, which preservation
must not attest as the same session/user. New
`hasExactIdentityStrings` runs after the 63/64/65 F checks in
`getSessionRaw` (present session/user `id`, session `userId`/
`activeOrganizationId`/`impersonatedBy` non-empty and unpadded;
state kept, mint self-revokes via the existing 44 F path).
Present fields only — 60 F subsets stay allowed.

Runbook updated: 66 F pin in the header chain + expected-outcome
paragraph, and the field-types abort-matrix row extended with the
empty/padded-identity form.

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **47/47 PASS**
  both TZ (was 46; +1 packet-66 test: mint resolved session/user
  with empty/padded identity self-revokes with no state,
  get-session empty/padded identity at cleanup keeps state with
  nothing signed out, positive controls real ids with null
  org/impersonator / real org+impersonator ids / id-less subset
  session pass baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **75 pass, 0 fail** UTC and **75/0**
  Asia/Dhaka (was 74/74 in packet 65; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file, `TMPDIR=/dev/shm`):
  session-preservation **47 checks**, auth-drizzle **309 checks**,
  Member-A prep **24 checks**, Member adjudication **19 checks**
  — UTC and Asia/Dhaka identical counts, all PASS, fail 0 each.
  (Harness-only change, golden surface untouched. Deps were
  symlinked from the packet-66 batch-B copy root for the run and
  the symlink removed after; no `node_modules` in the delivered
  copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P66F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 65)

Packet 66 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
