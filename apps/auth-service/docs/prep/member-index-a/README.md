# Member index recommendation A — apply prep (packet 38 batch F)

Status: **PREP ONLY. No live DDL, nothing under `prisma/migrations/`,
no shared registry/env edit, flags OFF.** Recommendation A (packet
34 E, re-proven 37 F + 38 F): add `member_organizationId_userId_idx`
instead of dropping the declared `@@index([organizationId, userId])`.
Boss/coordinator approval + staging first before any step below.

## Why A

- Org+user member lookups are a real hot shape (social-handoff,
  sms-sender, impersonation, org-limits, direct-reads); composite
  plan proven in scratch, single-column plan today.
- Non-unique btree: semantics unchanged, duplicate pairs allowed
  before and after; lookup rows byte-identical (goldens, both TZ).
- Ends the drift instead of deleting declared intent; allowlist
  entry (`scripts/drizzle-drift-allowlist.json`, expires 2027-02-01)
  can be removed in the same change. Must land before DDL ownership
  moves off Prisma (DEC-18).

## Pre-checks owed before applying (staging, read-only)

1. Confirm live absence + table size on staging `ecomate_auth`
   (golden proves migration-history shape, not the staging catalog):

   ```sql
   SELECT indexname, indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'member'
    ORDER BY indexname;
   SELECT count(*) AS member_rows,
          pg_size_pretty(pg_total_relation_size('"member"')) AS size
     FROM "member";
   ```

   Expect exactly `member_pkey`, `member_organizationId_idx`,
   `member_userId_idx`. If the composite already exists live, stop:
   drift shape changed, re-adjudicate (do not re-create).
2. Confirm no failed/pending auth migrations
   (`prisma migrate status` against staging).

## Apply sequence (coordinator, staging first)

1. Create the real migration from `migration.sql` in this folder,
   verbatim statement, e.g.
   `prisma/migrations/<timestamp>_member_org_user_index/migration.sql`
   (timestamp after `20261209090000_auth_index_hygiene`). Keep the
   plain `CREATE INDEX` form (tx-safe under `migrate deploy` at
   boot); CONCURRENTLY only as a deliberate non-transactional
   operator variant with `migrate resolve` bookkeeping — not default.
2. Same change, companions (none done in packet 38 F):
   - `src/database/schema.ts`: add to `member` table config
     `index('member_organizationId_userId_idx').on(table.organizationId, table.userId),`
     and delete the DRIFT comment block above the foreign keys.
   - `scripts/drizzle-drift-allowlist.json`: remove the auth-service
     `member_organizationId_userId_idx` entry (shared file —
     coordinator only).
   - Flip absence pins to presence: `tests/auth-drizzle-prep.test.ts`
     (schema index list), `tests/auth-drizzle-golden.test.ts`
     (live catalog pin), `tests/auth-member-index-adjudication-golden.test.ts`
     + `tests/auth-member-index-a-prep-golden.test.ts` (retire or
     invert), `scripts/drizzle-drift-gate-ab.test.mjs` fixtures if
     they name the member entry.
   - `prisma/schema.prisma` needs **no edit** — declaration already
     matches; that is the point of A.
3. Deploy staging (boot runs `prisma migrate deploy`), then verify:
   catalog query above shows the composite, valid + non-unique;
   `EXPLAIN` org+user lookup uses it; auth health + sign-in +
   member-gated flows (social handoff, SMS OTP gate) pass;
   drift gate green with allowlist entry gone.
4. Soak staging, then production in the same form. Rollback =
   new forward migration with `rollback.sql` statement + restore
   allowlist entry/pins/schema.ts comment (see rollback.sql header);
   never edit the applied migration.

## Proof on record

- Packet 37 F: `tests/auth-member-index-adjudication-golden.test.ts`
  19 checks both TZ (A vs B equivalence, plan switch, duplicates,
  TIMESTAMP(3) wall-UTC).
- Packet 39 E: same golden hardened — exact `pg_get_indexdef`,
  btree/non-partial/ready, duplicate insert after composite,
  parameterized plan, README pre-check queries verbatim in scratch,
  apply→rollback→re-apply→rollback cycle, FK count unchanged;
  unit pins single-statement prep files + README companions.
- Packet 38 F: `tests/auth-member-index-a-prep-golden.test.ts`
  applies `migration.sql` + `rollback.sql` from this folder
  verbatim in embedded-PG scratch, both TZ; unit guards pin that
  no migration under `prisma/migrations/` creates the composite yet
  and the allowlist entry is still present (prep, not applied).
