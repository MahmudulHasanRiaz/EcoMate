# Auth staging harness hardening — packet 43 batch F (2026-12-18)

Base packet 42, copy `ecomate-drizzle-p43f`. All 7 auth closures flag
OFF (env companions empty=OFF in `.env.example` + compose, re-verified),
residue pin 0 top-level / 68 Prisma OFF legs / 17 internalAdapter /
scripts 56 unchanged, Member index A still prep-only unapplied.
**No push, no flag ON, no live DB/DDL, staging/production untouched.**
No new query path, no SQL change; harness is operator-side prep only
(DEC-19 SaaS-only).

## False-PASS holes closed in `proof/staging-session-preservation.ts`

1. **"Unresolved" accepted any non-session response.** BA's exact
   session-less get-session shape is 200 + bare JSON `null`
   (tenant-registry test pin), but the harness also counted 401 and
   any 200 without a token (HTML maintenance/SPA page, `{}`,
   `{session:null}`) as unresolved. Each could fake tampered-cookie
   rejection, already-dead cleanup (state deleted while the session
   may still be live) and post-sign-out revocation. Now only
   200 + bare `null` is unresolved; everything else throws and
   state is kept.
2. **Already-expired mint passed baseline.** Sign-in never checked
   expiry, so a clock/config-broken mint wrote state its own
   `parseState` then refused (`mintedAt >= expiresAt`) — sequence
   dead, session unrecorded. Mint expiry must now be in the future
   before any state write (baseline + verify-drizzle fresh mint).
3. **Timestamp slack remained in state + boot line.** 42 F fixed
   non-ISO boot ts, but `Date.parse` still normalized
   `2026-02-30` to Mar 2, and state timestamps accepted slack forms
   (`Dec 18 2026`). Boot ts is now calendar-validated ISO
   (`parseIsoStrict`, offset allowed); state `expiresAt`/`mintedAt`/
   `bootTs` must be canonical harness-written `toISOString()`.
   get-session `expiresAt` uses the same strict parse.
4. **Duplicate/ambiguous cookies + attrs shape.** Duplicate
   `session_data` was kept at mint and accepted in state (replayed
   Cookie header ambiguous — server may read either copy); now
   refused both places. `cookieAttrs` (printed on flip mismatch)
   is pinned to its exact harness shape and must describe exactly
   the saved cookie names — no control/log-injection text via a
   hand-edited state. (One 42 F fixture updated to the consistent
   cookie+attrs shape.)
5. **Failed state write left live-cookie tmp residue.** The atomic
   tmp+rename write never cleaned the tmp file on failure — an
   untracked 0600 copy of the live cookie. Now removed on any
   write/chmod/rename failure, error rethrown.

Runbook (`STAGING-SESSION-PRESERVATION-RUNBOOK.md`) updated:
bare-null-only unresolved rule, expired-mint refusal, two new
abort-matrix rows.

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **16/16 PASS** both TZ
  (was 13; +3 packet-43 tests).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **44 pass, 0 fail** UTC and **44/0**
  Asia/Dhaka (was 41/41 in packet 42; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`): session-preservation **47 checks**,
  auth-drizzle **309 checks**, Member-A prep **24 checks**,
  Member adjudication **19 checks** — Asia/Dhaka PASS 5/5 in one
  run; UTC same counts 5/5 across one retry (first attempts hit
  `initdb` "No space left on device" on the shared 512M `/tmp`
  tmpfs under parallel-batch load — member-A re-run alone green;
  no test assertion failed).
- `tsc --noEmit` auth-service src exit 0; proof+changed test strict
  typecheck (`--ignoreConfig --strict --types node`) exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P43F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 42)

Packet 43 approval; operator runs the staging session sequence per
runbook (one closure at a time, adapter last); Member A approval +
staging catalog confirm; scripts-56 retire confirm + DEC-26 timing;
DEC-27 soak + backup before any production flip; DEC-18/DEC-26 last.
