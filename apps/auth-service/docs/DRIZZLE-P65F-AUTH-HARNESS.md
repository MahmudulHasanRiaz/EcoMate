# Auth session-preservation harness — packet 65 batch F (2026-12-18)

Base packet 64 (3c073b4f) → copy `ecomate-drizzle-p65f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit, no new
closure key.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Session lifetime-span coherence, the level 64 F left open. 64 F
ordered the session/user pair, but the session SPAN could still
exceed the session policy beside the exact `{session,user}` top
level, exact inner key sets, exact field types, canonical
spellings and internal/cross ordering:

- get-session `session:{expiresAt more than the 7d expiresIn
  after updatedAt}` (incl. by 1ms), internal and cross-object
  ordering otherwise coherent.

No real row spans that way on either adapter: BA 1.7.30
`createSession` computes `expiresAt = getDate(expiresIn)` before
binding `createdAt`/`updatedAt = new Date()`, the sliding-refresh
`updateSession` likewise computes `expiresAt` before
`updatedAt = new Date()`, and every other session update
(setActiveOrganization, impersonation fields) only advances
`updatedAt` against an unchanged `expiresAt`, shrinking the span.
An over-long span is a proxy/wrong-app body — or exactly what a
TZ-shifted `updatedAt` (Dhaka wall read as UTC, the OID-1114
divergence) or a mixed-row `expiresAt` mapping in the Drizzle
schema would emit after the flip, which preservation must not
attest as the same session. New `hasCoherentSessionLifetime`
runs after the 63/64 F ordering checks in `getSessionRaw`
(`expiresAt - updatedAt <= 7d`; state kept, mint self-revokes
via the existing 44 F path). Present fields only — 60 F subsets
stay allowed, and `createdAt` is deliberately unpinned (a
refreshed session legitimately expires more than 7d after it was
created).

Runbook updated: 65 F pin in the header chain + expected-outcome
paragraph, and the field-types abort-matrix row extended with the
over-long-span form.

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **46/46 PASS**
  both TZ (was 45; +1 packet-65 test: mint resolved session
  spanning over 7d from `updatedAt` incl. 1ms self-revokes with
  no state, get-session over-long span at cleanup keeps state
  with nothing signed out, positive controls span exactly 7d /
  under 7d after a later `updatedAt` / refreshed session created
  30d ago pass baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **74 pass, 0 fail** UTC and **74/0**
  Asia/Dhaka (was 73/73 in packet 64; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file, `TMPDIR=/dev/shm`):
  session-preservation **47 checks**, auth-drizzle **309 checks**,
  Member-A prep **24 checks**, Member adjudication **19 checks**
  — UTC and Asia/Dhaka identical counts, all PASS, fail 0 each.
  (Harness-only change, golden surface untouched. Deps were
  installed into the copy root for the run and removed after;
  no `node_modules` in the delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P65F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 64)

Packet 65 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
