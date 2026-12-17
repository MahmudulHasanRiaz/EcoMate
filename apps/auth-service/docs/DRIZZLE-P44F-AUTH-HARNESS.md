# Auth session-preservation harness/residue — packet 44 batch F (2026-12-18)

Base packet 43 (integrated), copy `ecomate-drizzle-p44f`. All 7 auth
closures flag OFF (env companions empty=OFF in `.env.example` +
compose, re-verified), residue pin 0 top-level / 68 Prisma OFF legs /
17 internalAdapter / scripts 56 unchanged (inside unit set below),
Member index A still prep-only unapplied. **No push, no flag ON, no
live DB/DDL, staging/production untouched.** No new query path, no
SQL change; harness is operator-side prep only (DEC-19 SaaS-only).

## Live-session residue closed in `proof/staging-session-preservation.ts`

1. **Baseline session orphaned by verify-drizzle.** Preservation +
   tamper passed, a fresh Drizzle session was minted and state
   overwritten — the Prisma-minted baseline session stayed live for
   its full 7d, tracked by nothing (cleanup only ever signed out
   the fresh mint). Now, once preservation + tamper are proven, the
   baseline session is signed out and revocation-proven (bare-null)
   **under Drizzle** before the fresh mint: cross-adapter revocation
   proof, and the sequence leaves zero live proof sessions.
   Revocation failure fails the phase before any fresh mint, state
   kept, verify-drizzle retryable as-is. A failure after baseline
   revocation says so explicitly: run cleanup (already-dead clears
   state), roll back, re-run from baseline.
2. **Failed mint orphaned a live session.** Sign-in validation
   failures after the server minted (duplicate cookies, missing
   Secure/HttpOnly, email mismatch, expired mint) and a baseline
   state-write failure after mint all propagated with the session
   still live and unrecorded; every retry added another. The mint
   is now self-revoked (sign-out + bare-null proof; already-dead
   counts proven) before the error propagates, or the error carries
   `WARNING minted session could NOT be proven revoked — revoke via
   internal ops`. Same for fresh-mint check/write failures in
   verify-drizzle. No-token responses (e.g. 2FA redirect) mint
   nothing and skip revocation.
3. **Mint expiry unbounded above.** 43 F refused an already-expired
   mint; a mint expiring far beyond the 7d `expiresIn` config
   (clock/config broken, or a different session policy than the one
   under proof) still passed. Expiry must now land inside
   now + 7d + 1h margin, else refused + self-revoked.
4. **State exact key set; state/evidence path collision.**
   `parseState` accepted smuggled extra fields; now exactly the 10
   harness-written keys. `AUTH_STAGING_PROOF_STATE` ==
   `AUTH_STAGING_PROOF_EVIDENCE` (same path or same inode via
   symlink/hardlink) is refused in `main()` before anything runs —
   evidence appends into the state file would corrupt both.

Runbook (`STAGING-SESSION-PRESERVATION-RUNBOOK.md`) updated:
baseline-revoked-under-Drizzle + zero-live-sessions claim, expiry
window, three new abort-matrix rows (baseline revocation failure /
post-revocation failure / WARNING unrevoked mint).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **19/19 PASS** both TZ
  (was 16; +3 packet-44 tests; sequence test now asserts
  sessions 1 after verify-drizzle, 0 after cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **47 pass, 0 fail** UTC and **47/0**
  Asia/Dhaka (was 44/44 in packet 43; retire 56 + residue 0/68/17 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`): session-preservation **47 checks**,
  auth-drizzle **309 checks**, Member-A prep **24 checks**,
  Member adjudication **19 checks** — UTC and Asia/Dhaka identical
  counts, all PASS. Note: first combined attempt (workspace
  `TMPDIR`) failed embedded-PG boot 4/5 both TZ and per-file reruns
  under shared-512M-`/tmp` parallel-batch pressure needed retries;
  every leg then passed alone with default TMPDIR, no assertion
  failure observed.
- `tsc --noEmit` auth-service src exit 0; proof+changed test strict
  typecheck (`--ignoreConfig --strict --types node`) exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P44F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 43)

Packet 44 approval; operator runs the staging session sequence per
runbook (one closure at a time, adapter last); Member A approval +
staging catalog confirm; scripts-56 retire confirm + DEC-26 timing;
DEC-27 soak + backup before any production flip; DEC-18/DEC-26 last.
