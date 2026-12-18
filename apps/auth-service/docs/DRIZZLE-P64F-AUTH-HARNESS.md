# Auth session-preservation harness — packet 64 batch F (2026-12-18)

Base deee047a (packet 63) → copy `ecomate-drizzle-p64f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit, no new
closure key.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Cross-object date coherence, the level 63 F left open. 63 F ordered
each object's dates internally, but the pair could still order
impossibly beside the exact `{session,user}` top level, exact inner
key sets, exact field types, canonical spellings and internal
ordering:

- get-session `session:{createdAt/updatedAt before
  user.createdAt}`, or a session expiring before its user was
  created;
- sign-in mint body `user:{createdAt after the resolved session's
  createdAt}` (incl. by 1ms), even when the resolved get-session
  user carried no `createdAt` to pin against.

No real pair orders that way on either adapter: the session row
FK-references the user row (`Session.userId -> User`, onDelete
Cascade in the prisma schema), so the user exists before any
session for it can be minted, updated or expire. A session
predating its user is a proxy/wrong-app body — or exactly what a
join/column mapping mixing user and session rows in the Drizzle
schema would emit after the flip, which preservation must not
attest as the same session/user. New `hasCoherentCrossDateOrder`
runs after the 63 F internal-order check in `getSessionRaw`
(user `createdAt` ≤ session `createdAt`/`updatedAt`/`expiresAt`;
state kept) and in `validateMint` against the resolved session's
dates (now carried on `ResolvedSession.sessionDates`; mint
self-revokes via the existing 44 F path). Present fields only —
60 F subsets stay allowed, and `user.updatedAt`/`banExpires` are
deliberately unpinned against the session (a profile update
legitimately postdates the session; a lapsed ban retains a past
`banExpires`).

Runbook updated: 64 F pin in the header chain + expected-outcome
paragraph, and the field-types abort-matrix row extended with the
session-predating-its-user form.

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **45/45 PASS**
  both TZ (was 44; +1 packet-64 test: sign-in mint user created
  after the resolved session incl. 1ms self-revokes with no state,
  get-session session-predating-user orderings keep state with
  nothing signed out, coherent-pair positive control incl.
  `user.createdAt = session.createdAt`, later `user.updatedAt`
  and past `banExpires` passes baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **73 pass, 0 fail** UTC and **73/0**
  Asia/Dhaka (was 72/72 in packet 63; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file, `TMPDIR=/dev/shm`):
  session-preservation **47 checks**, auth-drizzle **309 checks**,
  Member-A prep **24 checks**, Member adjudication **19 checks**
  — UTC and Asia/Dhaka identical counts, all PASS, fail 0 each.
  (Harness-only change, golden surface untouched. Deps were the
  shared `ecomate-drizzle/node_modules` via a root symlink in the
  copy for the run, removed after; no `node_modules` in the
  delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P64F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 63)

Packet 64 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
