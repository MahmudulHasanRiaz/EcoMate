# Monitoring Phase 0 — implementation (load-test gate)

Date: 2026-12-14. Companion: `docs/load-testing.md` (Phase 0 = §2 gate).
**No production load was run for this. Monitoring itself is passive
scraping only.**

## What already existed (verified in code)

- Backend + platform-api `GET /metrics` (prom-client): HTTP rate/latency
  by method/route/status_code, BullMQ queue gauges, tenant Prisma
  client cache, billing job run/success, TLS/domain probes, ops alerts.
  Caddy blocks `/metrics` on every public host — internal only.
- Auth service `GET /metrics` (in-memory counters).
- `monitoring/alert-rules.yml` (availability/queue/billing rules).
- Per-service CPU/memory limits in `docker-compose.yml` (no service can
  burn the whole host), Postgres `pg_stat_statements` preloaded +
  500 ms slow-query log, Redis `noeviction`.
- Sentry/ops-email hooks (`SENTRY_DSN`, `OPS_ALERT_EMAIL` prod warnings).

## What was missing, now added in code

`monitoring/docker-compose.monitoring.yml` — a **separate Swarm stack**
`ecomate-monitoring` (never a compose profile: Swarm ignores profiles,
so it would deploy unconditionally on both envs):

| Service | Pin | Watches |
|---|---|---|
| Prometheus | v3.15.0 | scrapes everything, 15 d / 5 GB retention cap |
| Grafana | 13.2.3 | provisioned datasource + EcoMate Overview dashboard |
| Alertmanager | v0.34.1 | grouping/inhibition, staging de-prioritised |
| node-exporter | v1.12.1 | host CPU/RAM/disk/network (global) |
| cAdvisor | v0.60.6 | per-container CPU/RAM/restarts (global) |
| postgres-exporter ×2 | v0.17.1 | prod + staging connections/locks/cache |
| redis-exporter ×2 | v1.67.0 | prod + staging memory/keys/clients |

One stack joins both overlay networks (`ecomate-prod_ecomate-network`,
`ecomate-staging_ecomate-network`, overridable) and scrapes
stack-prefixed DNS (`ecomate-prod_tenant-api:4000`, …) with an `env`
label on every series — prod and staging side by side, never confused.

Safety on the shared VPS: hard limits on every monitoring service
(total caps ≈2.25 CPU / 2.6 GB, reservations much lower), retention
capped by size, **no public ports** — Grafana binds `127.0.0.1:3000`
(host mode) for SSH-tunnel/Tailscale access only.

Alert rules expanded (`monitoring/alert-rules.yml`): service down,
5xx rate, p95 > 1 s, host CPU > 85%, memory < 10% available, swap,
disk free < 15%, container restart loops, Postgres connections > 80%,
Postgres/Redis unreachable, Redis memory, tenant-client saturation,
queue backlog/failures, billing stale/failing. Two pre-existing rule
bugs fixed: 5xx rule used label `status` (real label is `status_code`,
so it could never fire) and billing-stale treated the 0/1
`billing_job_last_success` gauge as a timestamp (now uses
`billing_job_last_run_timestamp_seconds`).

## Deploy checklist (Boss/operator, Portainer — not done by this change)

1. Create read-only exporter role in **both** Postgres instances:
   ```sql
   CREATE ROLE exporter LOGIN PASSWORD '<strong-unique>';
   GRANT pg_monitor TO exporter;
   CREATE EXTENSION IF NOT EXISTS pg_stat_statements; -- per database
   ```
   (`pg_stat_statements` is already preloaded; the extension object
   must exist in each DB before its views are queryable.)
2. Replace placeholder SMTP/from/to in `monitoring/alertmanager.yml`
   with the real ops mailbox; password via Swarm secret file, never
   in git.
3. Verify external network names in Portainer; set `PROD_NETWORK` /
   `STAGING_NETWORK` stack env if they differ.
4. Create Portainer git stack `ecomate-monitoring`, compose path
   `monitoring/docker-compose.monitoring.yml`, env:
   `GRAFANA_ADMIN_PASSWORD`, `PG_EXPORTER_PROD_DSN`,
   `PG_EXPORTER_STAGING_DSN` (Redis addrs default correctly).
   Confirm exporter image tags pull (pins above).
5. Verify: Prometheus targets all `up` (both envs), Grafana Overview
   panels populate, test alert reaches the ops mailbox, Grafana is
   **not** reachable from the public internet.
6. Watch monitoring's own CPU/RAM for 24 h against its caps before
   trusting it during a load test.

## Gate status vs load-testing §2

Covered by this stack once deployed+verified: host, per-service
container CPU/RAM/restarts, Postgres connections (+ slow queries via
existing log/`pg_stat_statements`), Redis memory, per-route
latency/errors, queue depth, alerting.
Still open after Phase 0: log aggregation searchable by tenant/request
id, uptime/Sentry confirmation in prod env, backup restore drill,
blackbox uptime probes from outside the VPS. No k6 run above smoke
until the deployed stack is verified green.
