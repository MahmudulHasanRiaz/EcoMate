# Auth proof prep — packet 37 batch F (2026-12-18)

Base head `3dace940`, all flags OFF, fail-to-Prisma exact. Prep only:
no push by this batch, no shared-file edit, no DDL applied anywhere,
no staging/production touched, no flag flipped. SQL-first check: no
new query path; proof SQL is parameterized/catalog reads in scratch.

## 1. Session-preservation staging proof harness

Embedded proof already exists (`tests/auth-session-preservation.test.ts`,
14 checks, both TZ — re-run packet 37 F, PASS). What was missing was
the operator harness for the real staging host (D-G3). Now:
`proof/staging-session-preservation.ts` + unit guards
(`tests/auth-staging-session-proof.test.ts`, 2/2 both TZ, mock fetch).

Why `disableCookieCache=true` on every get-session: prod config has
compact cookieCache 300s (`auth-options.ts`); a plain get-session
inside 5 min can resolve from the signed cookie and "prove"
preservation without touching the swapped adapter/DB. The harness
forces the DB read (BA 1.7.30 `session.mjs` honours the query flag).

Sequence (operator flips/restarts BETWEEN phases; harness never does):

```bash
cd apps/auth-service
export AUTH_STAGING_PROOF_CONFIRM=staging-session-preservation
export AUTH_STAGING_BASE_URL=https://<staging-auth-host>
export AUTH_STAGING_ALLOWED_HOST=<staging-auth-host>
export AUTH_STAGING_PROOF_STATE=/secure/path/p37f-state.json  # 0600, live cookie inside
export AUTH_STAGING_PROOF_EMAIL=<dedicated staging proof account>
export AUTH_STAGING_PROOF_PASSWORD=<from vault, never commit>
# Paste the CURRENT process boot line each phase (attestation only;
# /health does not expose the adapter — harness labels it as such):
export AUTH_STAGING_ADAPTER_LOG_LINE='<full logger line: {"ts":...,"level":"info","service":"auth-service","msg":"auth.database.adapter","adapter":"prisma","closures":{all 7, auth.adapter:false, others:false}}>'
node --import tsx proof/staging-session-preservation.ts baseline-prisma
# operator: set AUTH_DRIZZLE_DATABASE_ENABLED=true +
# AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER=true in STAGING env, restart auth
# only, capture new boot line (adapter=drizzle), then:
node --import tsx proof/staging-session-preservation.ts verify-drizzle
# operator: flag empty/OFF, restart auth only, capture boot line, then:
node --import tsx proof/staging-session-preservation.ts verify-rollback
node --import tsx proof/staging-session-preservation.ts cleanup
```

Packet 39 E hardening: boot line must be the full fresh (<=24h)
logger line naming exactly the 7 closures with every non-adapter
closure OFF; boot ts must strictly increase between phases (real
restart proof, stale-line replay refused); prod-shaped host
refused; tampered-cookie negative control each verify phase;
cleanup proves revocation (cookie unresolved after sign-out) or
labels already-dead; state shape/age validated, atomic 0600 write,
symlink refused; sign-in email identity checked; 15s fetch timeout;
embedded golden now mirrors prod cookieCache/updateAge/freshAge
and forces disableCookieCache on every preservation read.
Assertions: /health 200 + db ok each phase; pre-flip cookie resolves same
token SHA-256 + same user + exact same expiry after flip and after
rollback; fresh Drizzle sign-in token differs from baseline (proves
rollback direction); phase order/host enforced; secrets never printed
(SHA-256 prefixes only). Exact-expiry requires all phases inside the
1d `updateAge` window — a slid expiry fails closed with re-run
instruction, never a weakened pass. Abort/rollback at any FAIL:
flag OFF + restart, keep state file + boot lines as evidence, do not
proceed to the next closure. One closure at a time, adapter last
(existing order in DRIZZLE-SERVICE-TABLES-AND-SCRIPTS-CENSUS.md);
this harness covers `auth.adapter` session preservation only —
social/impersonation/lockout recipient-side flows remain their own
staging steps. Evidence packet: 4 PASS lines + 3 boot lines + env
diff (keys only) + restart timestamps; state file deleted by cleanup.

## 2. Member index drift adjudication prep (golden)

`tests/auth-member-index-adjudication-golden.test.ts`, gated
`AUTH_DRIZZLE_GOLDEN=1`, embedded PG 17.4, exact live migration DDL.
Packet 37 F result, BOTH TZ: **19 checks PASS** (UTC and Asia/Dhaka),
4,002 seeded member rows, composite 49,152 bytes, build 15–16 ms,
plan before `member_userId_idx` → after
`member_organizationId_userId_idx`.

Proven facts for the Boss/coordinator A/B call:

- Baseline catalog = `member_pkey` + `member_organizationId_idx` +
  `member_userId_idx`; composite absent (drift pin); Prisma schema
  still declares `@@index([organizationId, userId])`.
- Option A (add index, scratch-proven): btree, columns
  `(organizationId, userId)` exact order, **non-unique**, valid;
  org+user lookup rows byte-identical before/after; plan switches to
  composite; duplicate `(organizationId,userId)` rows allowed before
  AND after — A changes performance only, never semantics, and does
  not substitute for a future unique-constraint decision (which
  would need a live duplicate check first).
- Option B (drop `@@index` declaration): zero DDL; end-state catalog
  is exactly today's baseline (proven by drop-back equality);
  lookup rows identical; loses composite plan + declared intent.
- `createdAt` TIMESTAMP(3) wall `2026-12-17 06:30:00.123` reads as
  `2026-12-17T06:30:00.123Z` under both TZ via the scoped pool
  (OID 1114 UTC parser) — no Dhaka −6h shift on this path.

Recommendation stands (packet 34 E): **A**, Prisma-owned migration
staging first (plain `CREATE INDEX` in tx, or non-transactional
CONCURRENTLY step — member table small; coordinator picks), then in
the same change add index to Drizzle `schema.ts`, flip golden pin to
presence, remove allowlist entry (expires 2027-02-01). B is safe if
Boss prefers zero DDL; either must land before DDL ownership moves.
Nothing applied by this batch; staging catalog read
(`pg_indexes` on staging `ecomate_auth`) still owed to confirm live
absence before A, since golden proves migration-history shape, not
the staging catalog.

## Remaining / Boss calls

Packet 37 approval; run staging sequence above (operator + staging
env/restart access); Member A/B decision + staging catalog confirm;
scripts 56 retire confirm; DEC-27 soak before any production flip.
