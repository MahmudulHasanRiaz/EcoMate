# Packet 37 Batch G — Go/Rust shared-SQL contract (prep only)

Base: Packet 36 head `3dace940`, copied `ecomate-drizzle-p36` →
`ecomate-drizzle-p37g`. **Docs/prep only. No push, no deploy, no DDL,
no flag ON, no Go/Rust live-code flip.**

Authority: `DECISIONS.md` non-negotiable principle + #37
(2026-12-18 00:19 Dhaka): Inbox D1–D8 all **A**; purpose reaffirmed —
messaging/web high-concurrency → **Go fully**; complex
calculation/analytics (HR, accounting, inventory, analytics) → **Rust**.
DEC-24 still governs timing: Rust service resumption after full
Prisma→Drizzle migration; this packet only freezes the contract so
neither runtime forks the schema/query truth later.

## Truth table (do not blur)

| Surface | State at p36 | Live traffic claim |
|---|---|---|
| NestJS + Prisma | live path | yes (existing) |
| NestJS Drizzle closures (268 backend / 77 platform / auth) | flag OFF, fail-to-Prisma | **no** |
| Go `apps/inbox-intake` (go-api, 1 replica defined) | sender/courier flags default `false`, no Caddy canary in this packet | **0 claimed** |
| Go `apps/realtime-fanout` | `REALTIME_FANOUT_REPLICAS:-0` | **0** |
| Rust analytics-compute | napi compute core; P&L path only per Boss record, JS fallback retained | analytics compute only, **no DB service** |
| Rust file/media/courier-settlement-parse | napi pure-compute cores, no `sqlx`/postgres dep | **0 DB conns** |
| Future Go web/messaging + Rust calc services | this contract | **not built/flipped here** |

## Domain allocation (target, gated)

- **Go fully**: messaging/inbox ingest+send, webhooks, realtime/SSE/WS
  fanout, high-concurrency web edge/API paths proven by load numbers.
  Go owns no schema; it executes shared parameterized SQL under the
  withTenant contract (`02-…`).
- **Rust**: HR/payroll, accounting, inventory valuation/stock math,
  analytics/P&L/rollups and other complex calculation. Rust owns no
  schema; same `.sql`, same GUC contract, exact-decimal money
  (never float; rounding-once at named points, DEC-13 analogue).
- **NestJS** remains system of record for un-migrated domains until a
  route/domain flips behind its own gate (DEC-27 soak, recipient-side
  proof for sends, load proof for Go, golden parity for Rust).

## Files

1. `01-shared-sql-inventory.md` + `inventory.tsv` (generated) +
   `generate-inventory.py` — every `.sql` in `apps/`+`packages/`,
   classified; inline-SQL gap named.
2. `02-withtenant-set-config-contract.md` — normative tx/GUC contract
   identical for NestJS, Go (pgx), Rust (sqlx prep spec).
3. `03-pool-budget.md` — one `max_connections=300` budget across
   NestJS+Go+Rust, coexistence is the tight point.
4. `04-inbox-claim-go-parity.md` — D1–D8=A claim/outbox parity spec
   Node↔Go, parts unification, sweep, rollout order.

## Gates before any flip (none satisfied by this packet)

DEC-27 shadow/soak zero-diff; staging-first; recipient-side send proof
(sender SENT ≠ delivered); pool/load measurement at target replicas;
isolation suite through the actual runtime (and later PgBouncer,
DEC-11); Boss approval per flip. Prep ≠ pushed ≠ deployed ≠ live.
