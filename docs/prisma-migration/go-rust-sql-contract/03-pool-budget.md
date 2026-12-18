# 03 — Pool budget: NestJS + Go + Rust, one ceiling

Ceiling: `max_connections=300`, one PostgreSQL 16
(`docker-compose.yml:112`), 3 DBs (`ecomate`, `ecomate_platform`,
`ecomate_auth`). Plan headroom ≥ max(20%,20)=60 → **planned ceiling
240**; reserve **16** (migrations 6 + backup/restore 4 + exporter 1 +
manual 5). Steady + reserve ≤ 240. Counts are pool **ceilings**
(lazy creation, idle-close), verified against p36 code defaults;
stack-env overrides not read. Source inventory:
`prisma-migration/T1-CONNECTION-BUDGET.md`, re-checked at p36.

## Pools at p36 (defaults)

| Process | Pool | Max/proc | Procs | Ceiling | State |
|---|---|---:|---:|---:|---|
| tenant-api + tenant-worker | per-tenant Prisma 30 clients × 2 | 60 | 2 | 120 | live path |
| tenant-api + tenant-worker | Drizzle shared `TENANT_DB_POOL_MAX` | 20 | 2 | 0 / 40 flag-on | flag OFF, lazy |
| saas-api (platform) | Prisma `PLATFORM_DB_POOL_MAX` | 10 | 1 | 10 | live |
| saas-api | Drizzle `PLATFORM_DRIZZLE_POOL_MAX` | 5 | 1 | 0 / 5 flag-on | flag OFF (D7 coexistence) |
| auth | Prisma `AUTH_DB_POOL_MAX` | 10 | 1 | 10 | live |
| auth | Drizzle `AUTH_DRIZZLE_POOL_MAX` (clamp 1..10) | 4 | 1 | 0 / 4 flag-on | flag OFF |
| go-api (inbox-intake) | pgxpool `INBOX_DB_MAX_CONNS` | 16 | 1 | 16 | defined, sender/courier OFF, 0 live claim |
| realtime-fanout (Go) | no DB DSN | 0 | 0 replicas | 0 | dark |
| Rust compute (analytics/file/media/courier) | no sqlx/postgres dep | 0 | napi in-process | 0 | analytics P&L compute only |

Tunability gap (unchanged): `TENANT_DB_POOL_MAX`, `INBOX_DB_MAX_CONNS`,
`AUTH_DB_POOL_MAX`, `PLATFORM_DRIZZLE_POOL_MAX`, `AUTH_DRIZZLE_POOL_MAX`
have no compose passthrough — code defaults are stack values; tuning
needs compose+`.env.example`+portainer in the same change.
`PLATFORM_DB_POOL_MAX` and `TENANT_PRISMA_MAX_CLIENTS` are passthrough.

## Scenarios (steady + reserve 16 vs 240)

| Scenario | Steady | +reserve | Margin |
|---|---:|---:|---:|
| Today (Drizzle OFF) | 120+10+10+16 = 156 | 172 | 68 |
| Coexistence (all Drizzle pools open) | 156+40+5+4 = 205 | 221 | **19 — tightest point** |
| Post-migration (per-tenant Prisma deleted; tenant 20×2, platform 10, auth 10, Go 16) | 76 | 92 | 148 |
| Post + Rust calc service 1 replica (start max 10) | 86 | 102 | 138 |
| Post + Rust 2 replicas + Go 2 replicas | 112 | 128 | 112 |

Rules: no replica scale-up during coexistence (one extra tenant-api
= +80); a domain moving to Go/Rust claims a NestJS pool saving only
when measured **and** the NestJS pool is actually lowered in config;
Rust starts at max 10/replica, Go webhook pool sized from measured
concurrency (today 16 vs webhook concurrency 12/global 32 — re-measure
at canary, don't guess); per-tenant concurrency cap (DEC-12, sketch
4/process) protects fairness once 100–300 warm tenants share 20 conns;
CPU (1 core PG) binds before connections — load proof, not arithmetic,
authorises scale. PgBouncer post-migration (DEC-11) sketch: server
pools tenant 40 / platform 10 / auth 10 + reserve 5 ≈ 65 server conns.
