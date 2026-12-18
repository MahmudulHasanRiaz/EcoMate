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
(total caps 2.35 CPU / ~2.4 GB, reservations ~0.7 GB), retention
capped by size, **no public ports** — Grafana binds `127.0.0.1:3300`
(host mode; 3300 avoids the storefront's published 3000) for
SSH-tunnel/Tailscale access only. All passwords are Swarm secrets,
never stack env.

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

Order matters; each step is a gate for the next.

1. **GitHub first:** replace placeholder SMTP host/from/username/to in
   `monitoring/alertmanager.yml` with the real ops mailbox (same as
   `OPS_ALERT_EMAIL`); push to `main` (and `staging` to keep parity).
   Confirm the `Monitoring validate` workflow is green
   (promtool/amtool/compose/dashboard-uid). No image build is needed —
   all monitoring images are pinned upstream tags.
2. **Exporter role in both Postgres instances** (Portainer console on
   each `postgres` service, or `psql` as superuser). Different strong
   password per environment:
   ```sql
   CREATE ROLE exporter LOGIN PASSWORD '<strong-unique-per-env>';
   GRANT pg_monitor TO exporter;
   -- per database the exporter/app uses:
   \c ecomate
   CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
   \c ecomate_platform
   CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
   ```
   (`pg_stat_statements` is already preloaded via
   `shared_preload_libraries`; the extension object must exist in each
   DB before its views are queryable. `pg_monitor` is read-only stats
   access — no table data, no writes.)
3. **Portainer → Secrets:** create the four secrets the stack requires
   (exact names; values never in git/chat):
   `ecomate_monitoring_grafana_admin_password`,
   `ecomate_monitoring_alertmanager_smtp_password`,
   `ecomate_monitoring_pg_exporter_prod_password`,
   `ecomate_monitoring_pg_exporter_staging_password`
   (the last two are the exporter role passwords from step 2).
4. **Verify names in Portainer:** stacks are literally `ecomate-prod`
   and `ecomate-staging`, overlay networks
   `ecomate-prod_ecomate-network` / `ecomate-staging_ecomate-network`.
   If they differ, set `PROD_NETWORK` / `STAGING_NETWORK` (and the
   `PG_EXPORTER_*_URI` / `REDIS_EXPORTER_*_ADDR` / scrape targets)
   before deploying — do not deploy and debug DNS afterwards.
5. **Create Portainer git stack** `ecomate-monitoring`, repository =
   EcoMate, branch `main`, compose path
   `monitoring/docker-compose.monitoring.yml`. No env values are
   required with default names (optional: `GRAFANA_ADMIN_USER`,
   `GRAFANA_PORT`). Deploy; all 9 services must reach 1/1 (global
   exporters: 1 per node).
6. **Verify (all must pass):**
   - SSH tunnel `ssh -L 3300:127.0.0.1:3300 <vps>`, open Grafana,
     log in with the secret password, EcoMate Overview panels populate
     (no "Datasource not found").
   - Prometheus targets (via Grafana Explore `up`, or tunnel to the
     container): every `ecomate-*` job `up=1` for both envs, including
     `pg_up` and `redis_up` series present.
   - From a phone/other network: `http://<vps-public-ip>:3300`,
     `:9090`, `:9093` must NOT answer. If 3300 answers publicly, remove
     the stack immediately — host_ip was not honoured.
   - Test alert end-to-end: temporarily silence nothing; use
     Alertmanager's API via tunnel or stop the staging
     `redis-exporter` service for >2m and confirm the ops mailbox
     receives `EcoMateServiceDown` (env=staging) and the resolved mail
     after restoring it.
   - SQL spot-check as exporter (read-only proof):
     `SELECT count(*) FROM pg_stat_statements;` works;
     `CREATE TABLE x(i int);` must fail.
7. **Watch 24 h:** monitoring CPU/RAM vs caps (cAdvisor panels),
   Prometheus TSDB size trend vs 5 GB cap, no restart loops. Only
   then trust it as the load-test gate.

Rollback: remove the `ecomate-monitoring` stack in Portainer (app
stacks are untouched; monitoring only scrapes). Keep the volumes if
re-deploying soon; delete `ecomate-monitoring_prometheus-data` etc.
only to reclaim disk. Revoke access with
`DROP ROLE exporter;` in both Postgres instances and delete the four
secrets. Grafana admin password rotation is via Grafana UI/CLI — the
secret is only read on first start against an empty volume.

## Gate status vs load-testing §2

Covered by this stack once deployed+verified: host, per-service
container CPU/RAM/restarts, Postgres connections (+ slow queries via
existing log/`pg_stat_statements`), Redis memory, per-route
latency/errors, queue depth, alerting.
Still open after Phase 0: log aggregation searchable by tenant/request
id, uptime/Sentry confirmation in prod env, backup restore drill,
blackbox uptime probes from outside the VPS. No k6 run above smoke
until the deployed stack is verified green.
