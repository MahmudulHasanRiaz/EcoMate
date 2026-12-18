# Auth staging harness hardening — packet 42 batch F (2026-12-18)

Base packet 41 (`dcac5730`), copy `ecomate-drizzle-p42f`. All 7 auth
closures flag OFF, residue pin 0, scripts 56 unchanged, Member index
A still prep-only unapplied. **No push, no flag ON, no live DB/DDL,
staging/production untouched.** No new query path, no SQL change;
harness is operator-side prep only (DEC-19 SaaS-only).

## Gaps closed in `proof/staging-session-preservation.ts`

Fail-closed holes found by re-reading the 39 E/40 F harness against
its own runbook; each pinned by a new unit test:

1. **Baseline silently overwrote live state.** Re-running
   `baseline-prisma` mid-sequence replaced the state file, orphaning
   the recorded session and corrupting the sequence. Now refused
   before any fetch if a state entry exists (incl. dangling symlink);
   operator must finish/cleanup the old sequence.
2. **Cleanup never pinned identity.** Any resolving cookie was
   signed out and PASS printed, even if state had been corrupted/
   swapped to a different token/user. Now token+user hash must match
   state (expiry deliberately unpinned — a delayed cleanup may have
   slid); mismatch refuses sign-out, state kept.
3. **Permissions were write-only.** State read accepted a 0644
   live-cookie file; evidence append accepted a group/world-readable
   file and any parent dir; parent dirs only had to be unwritable
   (0755 passed) despite the runbook's 0700. Now parent must be
   fully private (no group/world bits) for state+evidence on read,
   write and append; existing state/evidence files must already be
   0600, refused rather than silently chmodded after exposure.
4. **Bad path orphaned a mint.** State-dir validation happened at
   `writeState`, after sign-in had minted a session nothing
   recorded. State/evidence paths are now pre-checked (evidence
   file created 0600 to prove writability) before health/sign-in.
5. **Evidence failure was ambiguous.** Append failure after state
   advanced looked like phase failure, inviting an out-of-order
   re-run. Error now says state advanced, do NOT re-run, file the
   PASS line manually.
6. **State/boot parsing slack.** State cookie accepted CR/LF header
   injection, duplicate `session_token`, and foreign cookies (it is
   replayed verbatim into a Cookie header); boot-line `ts` accepted
   any `Date.parse` string (e.g. `Dec 18 2026`), never a real logger
   line; `mintedAt` in the future passed the freshness check. All
   now refused; optional `session_data` still allowed.

Runbook (`STAGING-SESSION-PRESERVATION-RUNBOOK.md`) updated:
0700-exact precondition, no-leftover-state rule, cleanup identity,
evidence-failure instruction, three new abort-matrix rows.

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **13/13 PASS** UTC,
  **13/13 PASS** Asia/Dhaka (was 8; +5 packet-42 tests).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **41 pass, 0 fail** UTC and **41/0**
  Asia/Dhaka (was 36/36 in packet 41; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`): session-preservation **47 checks**,
  auth-drizzle **309 checks**, Member-A prep **24 checks**,
  Member adjudication **19 checks** — UTC PASS (5/5 tests) and
  Asia/Dhaka PASS (5/5 tests), identical check counts. Note: first
  Dhaka attempt hung in embedded-PG `initdb` (0 CPU, parallel-batch
  contention; UTC leg already green) — killed and re-run clean.
- `tsc --noEmit` auth-service src exit 0; proof+changed test strict
  typecheck (`--ignoreConfig --strict --types node`) exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P42F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 41)

Packet 42 approval; operator runs the staging session sequence per
runbook (one closure at a time, adapter last — now with 0700 state
dir and no leftover state file); Member A approval + staging
catalog confirm; scripts-56 retire confirm + DEC-26 timing;
DEC-27 soak + backup before any production flip; DEC-18/DEC-26 last.
