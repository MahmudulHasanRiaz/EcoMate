# DEC-29 composite FKs — money/stock prep (Packet 21A)

**Prep only. Nothing here is applied, and nothing auto-applies.** These files
live under `docs/`, deliberately outside `apps/backend/prisma/migrations/`, so
`prisma migrate deploy` never picks them up. Applying them is a separate,
Boss-approved staging step before money/stock write batches flip (DEC-29).
No flag, no live DDL in this packet.

## What / why
Today FKs are single-column (`fk -> parent.id`); nothing in the DB stops a
child row of tenant A pointing at a parent row of tenant B if app code (or a
future Rust/SQLx writer) gets tenant context wrong. RLS + explicit
`tenant_id=$1` are the current lines; composite FK
`(tenant_id, fk) -> parent(tenant_id, id)` is the DB-level backstop for
money/stock tables (skill: composite tenant-scoped FKs at least on
money/stock, DEC-29).

Scope/counts and the full table/FK list: `INVENTORY.md` (generated from the
Prisma schema by `generate.py`; regenerate, never hand-edit counts).
100 child tables, 188 composite FKs, 62 parent unique indexes.
3 PaymentOption FKs are already composite; `Order.sourceSlug -> SourcePlatform`
is excluded (global lookup, no `tenant_id`).

## Ordering (do not reorder)
1. `01-unique-indexes.sql` — `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS
   ... (tenant_id, id)` per parent. No write lock; **cannot run in a
   transaction** — `psql -f` autocommit, one statement at a time. A failed
   concurrent build leaves an INVALID index: check `04-verify.sql`, drop it
   `CONCURRENTLY`, re-run. Re-run of the whole file is a no-op.
2. `02-corrupt-row-scan.sql` — **gate**. Read-only, run as owner/BYPASSRLS
   (RLS hides corrupt rows from the app role). Every `corrupt_rows` must be 0.
   Non-zero: stop, report, Boss decides cleanup — never auto-delete
   money/stock rows. (This scoped scan is generated from the current schema;
   the packet-5 `DEC29-CORRUPT-ROW-SCAN.sql` predates newer FKs such as
   `Order.showroomId`/`Payment.accountId` and must not be the gate alone.)
3. `03-composite-fks.sql` — additive composite FKs, `NOT VALID` add (brief
   lock, enforces new writes immediately) then `VALIDATE CONSTRAINT`
   (existing-row scan, weaker lock). Idempotent DO blocks + re-runnable
   VALIDATE. On-delete mirrors each existing FK; `SET NULL` uses the PG15+
   column-list form `SET NULL (fk)` so NOT NULL `tenant_id` is never nulled —
   **verify `server_version >= 15` on the target before applying**.
   Existing single-column FKs stay in place: rollback is then exact, and
   dropping the singles is a later soak-gated decision (double enforcement
   cost until then is accepted and noted).
4. `04-verify.sql` — catalog proof: 0 invalid indexes, 0 unvalidated FKs,
   counts match INVENTORY.md.

Rollback: `99-rollback.sql` (drop composite FKs, then indexes CONCURRENTLY;
psql autocommit). Falls back to exactly today's integrity.

## Traps / decisions recorded
- Prisma drift: once applied manually, these indexes/FKs are not in
  `schema.prisma`; `prisma migrate dev` would try to drop them and the drift
  gate must allowlist them. Long-term home is the SQL-first DDL programme
  (DEC-1/DEC-29), or Prisma `@@unique([tenantId, id])` + composite relations
  if Boss prefers — decide before applying, not after.
- `ON UPDATE CASCADE` mirrors Prisma: changing a parent `tenant_id`/`id`
  would cascade to children. Both are treated immutable; no app path updates
  them. If that assumption ever breaks, revisit before applying.
- Plain id columns with no FK today (e.g. `Payment.journalEntryId`,
  `CostingLot.productId`, `InventoryLog.productId`) are **not** in this DDL —
  adding an FK there is a new integrity decision (ledger history may
  legitimately orphan). Full list at the end of `INVENTORY.md`.
- Lock notes: step 1 concurrent (no write lock, longer elapsed, invalid-index
  risk on failure); step 3 NOT VALID add is brief but still needs
  ACCESS EXCLUSIVE momentarily per table — apply off-peak on staging first,
  measure, then production only with Boss sign-off per DB (DEC-30).
- EcoMate-Web divergence (DEC-19): SaaS-only prep; Web decision deferred.

## Golden proof (Packet 21A, embedded PG)
Synthetic schema with all in-scope tables + existing single FKs: all 62
indexes + 188 FKs apply and validate; corrupt cross-tenant rows are detected
by the scan, rejected (23503) after step 3, valid rows accepted; SET NULL /
CASCADE / RESTRICT behaviour preserved; re-running steps 1+3 is a no-op;
rollback removes everything and the corrupt row is accepted again (proving
rollback), then re-apply succeeds. Numbers in the packet report.
