# Auth hardening — packet 39 batch E (2026-12-18)

Base: copy `ecomate-drizzle-p38` → `ecomate-drizzle-p39e`.
Auth residue still **0 top-level delegates** (p38f pin re-run).
All flags OFF, fail-to-Prisma exact. **No live DDL, no flag ON,
no push, no shared registry/env edit, staging/production untouched.**
SQL-first check: no new query path; prep SQL unchanged standard
`.sql`; golden reads parameterized/catalog only.

## Session-preservation / rollback harness hardening

Staging operator harness (`proof/staging-session-preservation.ts`):
- Boot attestation now requires the FULL fresh logger line
  (ts/level/service/msg, ≤24h old, ≤5min future), exactly the 7
  known closures, `auth.adapter` per phase and **every other
  closure OFF** (one closure at a time). Trimmed/stale lines refuse.
- **Restart proof:** boot ts must strictly increase between phases;
  replaying the baseline boot line at verify-drizzle fails.
- Prod-shaped host refused even if allowlisted; /health must report
  `status ok + db ok`; 15s fetch timeout, errors never echo secrets.
- Tampered-cookie negative control in both verify phases.
- Cleanup proves revocation (cookie unresolved after sign-out);
  already-dead session deletes state labelled; unrevoked keeps state.
- State shape/age validated (hashes, phase, timestamps, <1d
  updateAge, expiry future); atomic 0600 write (tmp+rename+chmod),
  symlink state path refused; sign-in email identity checked; only
  session_token/session_data cookies kept, exactly one token.

Embedded golden (`tests/auth-session-preservation.test.ts`):
now mirrors prod session config (cookieCache compact 300s,
updateAge/freshAge 1d — previously absent, so cache-masking was
untested), every preservation read forces `disableCookieCache`,
cache cookie presence asserted, tampered cookie rejected, rollback
expiry equality, reverse Prisma credential sign-in, flip-flop
idempotent (both cookies survive 2nd flip ON), expired handoff
claim 0, Prisma sign-out revokes for Drizzle read (per-session).

## Member index A prep verification (still prep, not applied)

Golden hardened: exact `pg_get_indexdef`, btree/non-partial/ready,
duplicate insert AFTER composite (functional non-unique),
parameterized plan, README staging pre-check queries verbatim in
scratch, apply→rollback→re-apply→rollback cycle, FK count
unchanged. Unit: single-statement prep files, rollback plain form,
README companions present, allowlist owner, Prisma Member
@@index list exact, latest-migration ordering anchor pinned.
Prep SQL/README sequence unchanged in substance; staging catalog
confirm + Boss/coordinator approval still owed before any apply.

## Proof (embedded PG 17.4, exact live migration DDL)

- Golden both TZ (UTC + Asia/Dhaka identical):
  session-preservation **23 checks PASS** (was 14),
  member-index-A prep **24 checks PASS** (was 12).
  Note: /tmp tmpfs was full from parallel batches; golden scratch
  routed via `TMPDIR=/dev/shm/p39e` (exec-capable), removed after.
- Unit both TZ: staging-proof (5) + residue p38f/p36d + flags +
  prep + member unit = **35 pass, 1 gated skip** each TZ.
- `tsc --noEmit` auth-service src exit 0; proof+changed tests
  strict typecheck clean. Flags OFF = exact Prisma throughout.

## Remaining / Boss calls

Packet 39 approval; staging session sequence run by operator
(one closure at a time, adapter last) with new full boot lines;
Member A approval + staging catalog confirm + coordinator
companions at apply; scripts-56 retire confirm; DEC-27 soak +
backup before production flip; DEC-18/DEC-26 last.
EcoMate-Web divergence: SaaS-only flag-off (DEC-19).
