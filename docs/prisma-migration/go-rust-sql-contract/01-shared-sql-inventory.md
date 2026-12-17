# 01 — Shared `.sql` inventory (measured at p36 copy)

Generated manifest: `inventory.tsv` (211 files + header, sha256 each;
regen: `generate-inventory.py`). Scan scope `apps/` + `packages/`,
`node_modules` excluded.

| App / DB | migration | rollback | golden (test-only) | other | total |
|---|---:|---:|---:|---:|---:|
| backend (tenant `ecomate`) | 66 | 22 | 20 | 2 prisma + 3 scripts | 113 |
| platform-api (`ecomate_platform`) | 54 | 35 | 2 | — | 91 |
| auth-service (`ecomate_auth`) | 5 | 2 | — | — | 7 |
| **Total** | **125** | **59** | **22** | **5** | **211** |

## What is shared truth today — and what is not

- **DDL truth**: the 125 `migration.sql` files (FORCE RLS, policies,
  triggers, indexes live there as plain SQL). Go already reads the
  tenant schema these define (`apps/inbox-intake` pgx, no schema fork);
  a future Rust/sqlx service must do the same. `rollback.sql` (59) is
  companion, never auto-applied. Enum `ADD VALUE` never shares a file
  with DML using the value (55P04 rule).
- **Not production truth**: 22 golden-schema `.sql` (test fixtures),
  3 backend scripts + 2 prisma-other (manual/backfill/verify). A
  Go/Rust build must never apply these.
- **Gap (named, not hidden)**: hot-path queries are **not** `.sql`
  files yet. They are parameterized pure SQL inline in 134
  `*-drizzle.repository.ts` files (backend/platform/auth) and in Go
  `internal/store/*.go`. That satisfies `$1`-parameterized/Rust-
  shareable *shape*, but there is no single query catalogue a Rust
  service can `include_str!`/embed. Prep step before Rust DB work:
  extract each flipped domain's queries into versioned `.sql` files
  (one query per file, `$1..$n` only, header: domain, tenant predicate,
  isolation, timeout, golden fixture id) and have NestJS/Go/Rust load
  the same bytes — hash-pinned via this manifest format. Until then,
  copying a query into Rust by hand is a fork and fails review.
- **Single DDL owner per DB**: backend owns tenant DDL, platform-api
  platform DDL, auth-service auth DDL. Go/Rust services are
  **consumers**: no migrations, no `CREATE/ALTER` at boot, runtime role
  non-owner NOBYPASSRLS (Go already refuses owner/superuser DSN;
  Rust must copy that boot check, `02-…` §5).
- Drizzle schema TS and Prisma schema are *descriptions*; where they
  disagree with migration `.sql` + live catalog, catalog wins and the
  drift gate must catch it. Go/Rust codegen (if any) generates from
  the catalog/migrations, never from an ORM model alone.
