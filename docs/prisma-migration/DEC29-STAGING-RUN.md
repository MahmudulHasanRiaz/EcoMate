# DEC-29 corrupt-row scan — staging runbook (Packet 21, 2026-12-17)

Read-only scan for child rows whose FK parent belongs to a **different
tenant**. This is the gate before the DEC-29 composite-FK DDL programme
(unique `(tenant_id, id)` on parents, then composite FKs on children) and
before money/stock dual-path batches. **No live run has happened yet** —
this document is the exact procedure for the first staging run.

Files (all in `docs/prisma-migration/`):

| File | Purpose |
|---|---|
| `dec29-corrupt-row-scan.sql` | Generated scan. Do not hand-edit. |
| `dec29-corrupt-row-scan.sh` | Runner: RLS-visibility guard, psql vars, exit codes. |
| `dec29-generate-scan.py` | Regenerates the SQL from `apps/backend/prisma/schema.prisma`; `--check` is the drift gate. |
| `dec29-scan-proof.mjs` | Embedded-Postgres proof (dev only, 16/16). |
| `DEC29-STAGING-RUN.md` | This runbook. |

## Audit of the packet-5 scan (why it was replaced)

The packet-5 `DEC29-CORRUPT-ROW-SCAN.sql` claimed "255 tenant-child FK
relations, both sides tenant-scoped". Audited against the current schema
(242 models, 240 with `tenant_id`, 298 explicit FK relations):

- **All 255 relations present were correct** — table names (including all
  five `@@map` renames: `UserProfile→"User"`,
  `UserPermissionOverride→user_permission_overrides`,
  `AuthSettings→auth_settings`, `Review→reviews`,
  `ExpenseCategory→expense_categories`), FK columns and `tenant_id`
  columns verified programmatically, 0 mismatches, 0 duplicates, 0 extras.
- **But 41 relations were missing.** Root cause: the old generator only
  emitted *unnamed* `@relation` fields. Missing = all **38 named
  relations** (e.g. `Order.assignedToId→UserProfile`,
  `Category.parentId→Category`, `Payment.accountId→Account`,
  `StockTransfer.sourceWarehouseId→Warehouse`, `Return.orderId→Order`)
  plus the **3 composite** `(tenant_id, paymentOptionType) →
  PaymentOption(tenant_id, type)` relations. Packet-4's own inventory
  (295 single-field FKs) already contradicted the 255 count.
- Correct coverage is **296** explicit FK relations where child and parent
  both carry `tenant_id` (255 unnamed + 38 named + 3 composite). The other
  2 explicit FKs point at global non-tenant parents
  (`Order.sourceSlug→SourcePlatform`,
  `MarketingConnection.platformId→MarketingPlatform`) and are excluded by
  design. There are no implicit many-to-many join tables in the schema.
- Added on top of the old design:
  - **dangling_rows** per relation (FK non-NULL, parent row absent —
    impossible while the FK constraint exists, so >0 proves the constraint
    is missing/dropped or rows predate it). The old inner JOIN was blind
    to these.
  - **117 soft references** (scalar `*Id` columns with no FK constraint,
    e.g. `InventoryLog.productId`, `CostingLot.productId`,
    `PhysicalReservation.orderId`, `Payment.journalEntryId`,
    actor/created-by user ids) reported separately as **review-only** —
    they never block composite-FK enforcement. Ambiguous/external id
    spaces are excluded and listed in the generator.
  - **Preflight**: role/RLS visibility evidence, catalog-drift check
    (every table/column the scan touches), nullable-`tenant_id` check.
  - **RLS false-PASS guard** in the runner (below). Proven load-bearing:
    on the seeded proof DB, the same scan run as a FORCE-RLS app role
    returned `PASS` over 296 corrupt rows it could not see.
  - Summary verdict lines + non-zero detail only (`--full-detail` lists
    all 413 relations), exit codes, `statement_timeout`/`lock_timeout`
    as psql variables.

Proof (embedded PostgreSQL 17.5 via PGlite, `dec29-scan-proof.mjs`,
16/16): clean two-tenant seed → `PASS`/`CLEAN`, all 413 relations listed
at zero (zero false positives, NULL FKs ignored); then exactly one
corrupt + one dangling row seeded per FK relation and one corrupt per
soft reference → `FAIL … total_corrupt=296 total_dangling=296`,
soft `REVIEW … total_corrupt=117`, every relation exactly 1/1 — no
over- or under-count. INSERT inside the READ ONLY transaction is
rejected. Caveat: PGlite/WASM cannot enforce `statement_timeout` (no
SIGALRM); the proof verifies the `SET LOCAL` wiring, enforcement is
native-PostgreSQL behaviour. Proof tables use text ids/FKs and no FK
constraints, so it proves scan logic, not live-schema types.

## Before you run

1. **Staging only.** Production gets its own run later, separately, with
   Boss go, before any production composite-FK DDL (DEC-30 per-DB).
2. **Role must see every tenant's rows**: BYPASSRLS/superuser, or the
   table owner where FORCE RLS is off. Do **not** use the app role
   (`ecomate_app`) — under RLS it sees a subset and can false-PASS. The
   runner refuses that case (exit 2); never override with
   `--allow-rls-risk` for a decision-grade run.
3. The scan is read-only (one `READ ONLY` transaction, `ROLLBACK`, no
   DDL/writes) but it does read every tenant table: 413 relation branches
   in two statements, each a child-table scan + parent PK join. Run
   off-peak. The open snapshot can delay vacuum while it runs; default
   `statement_timeout` is 300s (the compose server default of 30s is
   overridden by `SET LOCAL` for this transaction only).
4. Confirm the SQL still matches the schema in the checkout you run from:

   ```bash
   python3 docs/prisma-migration/dec29-generate-scan.py --check
   # OK: scan matches schema (296 FK + 117 soft relations).
   ```

## Exact staging command

From a repo checkout on a host with `psql` and network access to the
staging database (fill in the staging host and owner role; the password
is read interactively and never printed):

```bash
cd <repo-checkout>
export PGHOST=<staging-db-host> PGPORT=5432 PGDATABASE=ecomate PGUSER=<owner-or-bypassrls-role>
read -s PGPASSWORD && export PGPASSWORD && echo
docs/prisma-migration/dec29-corrupt-row-scan.sh \
  --log "/tmp/dec29-staging-$(date +%F-%H%M).log"
echo "exit=$?"
```

If `psql` only exists inside the postgres container, copy the two scan
files in and run the same wrapper there (the container's
`POSTGRES_USER` is the owner role; do not echo its password):

```bash
docker cp docs/prisma-migration/dec29-corrupt-row-scan.sql <postgres-container>:/tmp/
docker cp docs/prisma-migration/dec29-corrupt-row-scan.sh  <postgres-container>:/tmp/
docker exec -e PGDATABASE=ecomate -e PGUSER=<owner-role> <postgres-container> \
  bash /tmp/dec29-corrupt-row-scan.sh --log /tmp/dec29-staging.log
```

Exit codes: `0` PASS, `3` FAIL (corrupt/dangling found), `2` refused
(RLS visibility risk), `1` usage/connection/SQL error. A soft
`REVIEW` alone keeps exit 0.

## Expected output (clean staging)

```text
DEC29_VISIBILITY OK bypassrls/superuser        (or: OK owner-no-force-rls)
DEC29_PREFLIGHT db=ecomate user=<role> superuser=<t/f> bypassrls=<t/f> app_tenant_id_guc=<unset> tenant_tables_force_rls=<n> tenant_tables_rls_enabled=<n>
DEC29_VERDICT=PASS relations=296 relations_with_findings=0 total_corrupt=0 total_dangling=0
DEC29_SOFT_VERDICT=CLEAN relations=117 relations_with_findings=0 total_corrupt=0 total_dangling=0
DEC29_RESULT DEC29_VERDICT=PASS DEC29_SOFT_VERDICT=CLEAN
exit=0
```

No `DEC29_PREFLIGHT_MISSING` or `DEC29_PREFLIGHT_NULLABLE_TENANT_ID`
lines, and no per-relation detail lines (detail prints only non-zero
relations unless `--full-detail`).

## Decision tree

- **Exit 2 / `DEC29_VISIBILITY RISK …`** — wrong role. Re-run as
  owner/BYPASSRLS. A PASS from this role would be meaningless; do not
  record it as evidence.
- **SQL error, or any `DEC29_PREFLIGHT_MISSING` line** — staging catalog
  ≠ schema the scan was generated from (migration drift or wrong DB).
  Stop. Reconcile staging migrations first; if the schema legitimately
  changed, regenerate (`dec29-generate-scan.py`, no `--check`) in a
  reviewed commit. Never hand-edit the SQL to skip a relation.
- **`DEC29_PREFLIGHT_NULLABLE_TENANT_ID` lines** — drift: schema says
  `tenant_id` is required on all 240 tenant models. Investigate the
  migration that left it nullable before trusting a PASS (NULL-tenant
  child joining NULL-tenant parent escapes the check).
- **Statement timeout** — re-run off-peak with a larger budget, e.g.
  `--statement-timeout 900s`. Do not split the scan by hand; one
  statement = one consistent snapshot. If it still times out, check
  child-table sizes and FK-column indexes before retrying.
- **`DEC29_VERDICT=PASS` + soft `CLEAN`** — staging gate satisfied.
  Save the log with the packet evidence. Next step is the composite-FK
  DDL design packet (parents' unique `(tenant_id, id)` first, money/
  stock tables first per DEC-29), then repeat this scan on production
  as its own Boss-approved step. Re-run after any data fix and
  immediately before DDL — PASS is a point-in-time snapshot, and new
  corrupt rows remain possible until composite FKs are enforced.
- **`PASS` + soft `REVIEW`** — FK gate passes; soft findings are
  triage, not a blocker. For each listed soft relation, sample rows
  (template below), classify: legitimate (auth-service actor id,
  deleted parent, historical snapshot) vs genuinely cross-tenant
  reference. Fix genuine ones in a separate approved data packet;
  record the classification so the next run's REVIEW list is expected,
  not re-investigated from zero.
- **`DEC29_VERDICT=FAIL`, `total_corrupt > 0`** — **stop: no composite-FK
  DDL, no money/stock flip on affected tables.** For each listed
  relation, sample the offending rows (ids + tenant ids only, template
  below), find the writer that created them (app bug, tenant migration,
  seed, manual SQL), and fix the writer first. Then decide per relation
  with Boss: repoint to the same-tenant parent, NULL the FK (only if
  nullable and semantics allow), delete the child, or move the child to
  the parent's tenant. Money/stock relations first (`Order`,
  `OrderItem`, `Payment`, `Refund`, `CostingLot*`, `Physical*`,
  `StockTransfer*`, `PurchaseItem`, `JournalEntryLine`, `PayslipItem`,
  `CouponUsage`). Backup before any data fix, fix in a transaction with
  an audit record, re-run the scan until PASS. Never bulk-delete from
  the scan output alone.
- **`FAIL` with dangling only (`total_corrupt=0`)** — FK constraint is
  missing/dropped on those relations, or rows predate it. Check
  `pg_constraint` for the relation, clean or repoint the dangling rows,
  restore the FK in the DDL packet, re-run.
- **Composite `PaymentOption` findings** — corrupt = the
  `paymentOptionType` exists only under another tenant (missing
  `PaymentOption` seed row for this tenant, or wrong type written);
  dangling = type exists under no tenant. Fix seed/config, not the
  child rows, unless the type itself is wrong.

Sample-row template for one reported relation (read-only; substitute
the child/parent tables and FK column from the relation label, keep the
column list to ids/tenant ids — no customer PII in logs):

```sql
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';
SELECT c.id AS child_id, c.tenant_id AS child_tenant,
       c."<fkColumn>" AS fk_value, p.tenant_id AS parent_tenant
FROM "<ChildTable>" c
JOIN "<ParentTable>" p ON p.id = c."<fkColumn>"
WHERE c.tenant_id IS DISTINCT FROM p.tenant_id
LIMIT 20;
ROLLBACK;
```

## Scope limits of a PASS

- Covers the 296 explicit FK relations + 117 curated soft references in
  the **backend tenant DB only**. Platform-api and auth-service DBs have
  no tenant FK programme and are out of scope.
- Polymorphic references (`entityId`, `referenceId`, …) and external id
  spaces (provider/display/session ids) are not scanned — a PASS says
  nothing about them.
- PASS proves no cross-tenant FK rows existed at scan time. It does not
  prove the writers are correct; only composite-FK enforcement does that
  permanently.
