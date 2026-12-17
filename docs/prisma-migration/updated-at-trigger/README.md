# DEC-5/6/7 updatedAt trigger — DDL prep (Packet 35 batch E)

**Prep only. Nothing here is applied, and nothing auto-applies.** Files live
under `docs/`, outside `apps/*/prisma/migrations/`, so `prisma migrate deploy`
never picks them up. Prisma remains DDL owner per DB; applying is a separate
Boss-approved per-DB sign-off, staging first, as its own migration packet
(single-DDL-owner rule). No flag, no live DDL in this packet.

## What / why

`@updatedAt` is Prisma client-side today: raw SQL and any writer that forgets
to stamp leaves `updatedAt` stale, and the inbox delta-sync cursor
(`updatedAt > cursor`) can miss rows. DEC-5/6/7 decided the end state: a DB
`BEFORE UPDATE` trigger on every `@updatedAt` column, `updateMany` stamped
too, `clock_timestamp()` (not transaction-start `now()`).

Generated from the Prisma schemas by `generate.py` (regenerate, never
hand-edit; `--check` fails on drift):

| App | Triggers | Columns |
|---|---|---|
| backend | 153 | 149 `updatedAt` + 4 `lastSeenAt`; 3 `timestamptz(6)` (security-event dailies) |
| platform-api | 44 | all `updatedAt` `timestamp(3)` |
| auth-service | 6 | all `updatedAt` `timestamp(3)` |

`TrackingContext` carries both `updatedAt` and `lastSeenAt` `@updatedAt`, so
it gets two triggers — same semantics Prisma applies today.

## Semantics (explicit-write audit, packet 4/5 + refreshed packet 35E)

```sql
IF NEW."updatedAt" IS NOT DISTINCT FROM OLD."updatedAt" THEN
  NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');  -- timestamp(3)
END IF;
```

- **Explicit values preserved exactly.** Prisma client stamps, Drizzle
  repositories' explicit `(now() AT TIME ZONE 'UTC')` (119 backend
  `*-drizzle*` files reference `updatedAt` today), backup-restore non-now
  values, and backfill scripts all keep their value; the trigger only fills
  in when the writer did not change the column. While Prisma is the writer
  the trigger is therefore a no-op — it becomes load-bearing for raw SQL /
  future Rust writers, which is the point.
- **INSERT untouched** (seed/fixture explicit values unaffected).
- **TZ correctness:** `timestamp(3)` columns store UTC wall time (Prisma
  convention). Bare `clock_timestamp()` returns `timestamptz`; assigning it
  to `timestamp` casts through the session `TimeZone` GUC and would shift
  the stored value on any non-UTC session. The generated expression pins
  `AT TIME ZONE 'UTC'`; `timestamptz(6)` columns use bare
  `clock_timestamp()`. Golden-proven under `SET TIME ZONE 'Asia/Dhaka'`.
- Known accepted edge: a writer explicitly setting `updatedAt` to exactly
  its old value gets re-stamped. No such writer was found in the audit;
  exceptions need proven harm (DEC-6).

## Files / apply order (when Boss signs per DB)

1. `<app>.sql` — functions (`touch_updated_at`, `touch_updated_at_tz`,
   `touch_last_seen_at`) + one `*_touch` trigger per column. Idempotent
   (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` + create);
   brief `ACCESS EXCLUSIVE` lock per table on trigger creation — off-peak.
2. `verify-<app>.sql` — read-only; `missing=0, extra=0` required.
3. `99-rollback-<app>.sql` — drops triggers then functions; restores exactly
   today's behaviour (no data change either way).

Apply per DB in this order of risk: staging backend → soak (DEC-27) →
staging platform/auth → production per DB with its own sign-off (DEC-30).
Do not bundle with composite-FK or flag flips in the same deploy — one
suspect per diff.

## Proof (packet 35E, scratch only)

`golden35e.mts` (prisma-migration review folder): real migration history
applied from empty in scratch PostgreSQL (PGlite 17.5 + pg_trgm), trigger
SQL applied, verify 0/0 all three apps, raw UPDATE stamps UTC wall time
under session TZ Asia/Dhaka, explicit value preserved, multi-row update
stamps every row, `timestamptz` column stamped, rollback clean — 13/13.
Scratch proof is not staging proof; staging catalog + soak evidence still
owed before any production apply.
