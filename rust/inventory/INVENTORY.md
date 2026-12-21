# EcoMate Node Backend Inventory — Batch 0 Lane A

Extracted 2026-12-22 from repo `MahmudulHasanRiaz/EcoMate` main
`69d487c923d59fa6ba79f1fe29d7843f3cf40b5c` (tree 8,182 entries, not truncated;
3,475 backend/platform/auth/inbox source files + 166 Go/Rust files fetched
read-only via GitHub API, parsed statically). Nothing pushed, repo untouched.
Env var **names only** — no values/secrets anywhere in this inventory.

## Files

| File | Contents |
|---|---|
| `routes.csv` / `routes.json` | 1,603 routes: service, method, full path, module, controller, handler, guards/permissions decorators, file:line |
| `module-route-counts.json` | Route count per service+module |
| `queues.csv` / `queues.json` | 35 rows: registerQueue + @Processor, resolved queue name, concurrency, payload type |
| `job-payload-types.csv` / `.json` | 63 job/payload interface field lists |
| `job-adds.csv` / `.json` | Literal `queue.add('job', {...})` call sites with payload keys (partial, see gaps) |
| `schedulers.csv` / `.json` | 44 setInterval / BullMQ-repeat scheduler sites (no @Cron anywhere) |
| `crons.json` | Empty — verified: zero `@Cron`/`@Interval`/`@Timeout` decorators |
| `websocket.csv` / `.json` | Gateways, subscribe events, emit events, room patterns |
| `env-vars.csv` / `.json` | Env names per service from code + docker-compose (names only) |
| `env-example-names.txt` | 1,488 names from root `.env.example` |
| `integration-hosts.csv` / `.json` | 65 external hosts referenced in backend/platform/auth code |

## Services (docker-compose)

Backend-relevant: `tenant-api` (NestJS/Fastify, port 4000, WORKER_MODE=api),
`tenant-worker` (same image, WORKER_MODE=worker, BullMQ processors only),
`saas-api` (platform-api, port 4100), `auth` (auth-service, Better Auth),
`go-api` + `realtime-fanout` (Go `apps/inbox-intake`, dark — no live traffic
per memory; routes inventoried for the Rust port decision),
`postgres`, `redis`, `caddy`, `media`, `downloads-sync`.
Frontend (out of scope, unchanged): tenant-storefront/admin/pos,
saas-console-admin, saas-landing. Small Rust compute apps already in repo:
`analytics-compute`, `courier-settlement-parse`, `file-compute`,
`media-compute` (napi/flag-off era — superseded by full-Rust decision).
`apps/shopify-app` and `apps/wordpress-plugin` are separate surfaces.

Global prefix: `/api` on tenant-api (excludes `/` and `GET /metrics`) and
saas-api (excludes `GET /metrics`). Route paths in `routes.csv` include `/api`.

## Routes — 1,603 total

- tenant-api: **1,187** routes, 109 modules with routes.
  Methods (tenant+saas): GET 735, POST 550, DELETE 106, PATCH 95, PUT 81.
  Top modules: marketing 96, inbox 82, stores 77, courier-manager 56,
  orders 36, courier-settlement 34, business-analytics 29, inventory 27,
  gateways 25, tracking 24, media 22, hr-self-service 22, warehouses 22,
  commissions 20, channel-entities 20. Full per-module counts in
  `module-route-counts.json`.
- saas-api: **380** routes, 31 modules. Top: pricing 46, billing 34,
  settings 33, tenants 28, internal 27, console-inbox 26, media 22,
  blog 16, leads 16, plan-change-requests 15, users 14, domains 13.
- auth: **19** rows — `GET /health`, `GET /metrics`, `/auth/social/start`,
  `/auth/two-factor`, `/auth/social/app-return`, 13 `/internal/*` routes
  (membership(s), users CRUD/by-email/search, sessions, impersonation/issue,
  role-sync, mfa-reset, revoke-all, organizations/provision), plus
  `* /api/better-auth/*` delegated to the Better Auth handler (its internal
  endpoint set is plugin-defined, not enumerated here — see gaps).
- go-api (dark): **17** routes — health/readyz/metrics, Meta/WhatsApp/TikTok
  inbox webhooks, WooCommerce/Shopify/custom store webhooks,
  courier webhooks `POST /api/webhooks/courier/{name}`,
  `POST /internal/inbox/socket-ticket/verify`, `/api/socket.io/` realtime.
- Guards/permissions: 836 routes carry explicit decorators in
  `guards_permissions` (e.g. `Roles('superadmin','admin','employee')`,
  `RequiresFeature(...)`, `Public`, `SkipTenant`, `SkipSubscription`,
  `UseGuards(...)`). Routes without decorators rely on global guards —
  the global guard chain must be read from app.module/main per service
  during port (not flattened into this inventory).
- One duplicate method+path in tenant-api: `GET /api/gateways/:code`
  (two handlers — verify which wins in Nest registration order).

## Queues — 22 resolved queue names, 21 processors (all tenant backend)

BullMQ on Redis. Processors run in `tenant-worker` only
(WORKER_MODE gating); schedulers stay on tenant-api.

| Queue | Concurrency | Payload type |
|---|---|---|
| tracking (+ tracking-dlq registered) | 25 | DispatchJob |
| email | 20 | EmailJob |
| store-stock-sync | 10 | (inline) |
| store-product-sync / store-order-ingest / store-order-push / store-product-import-images | 5 each | (inline) |
| store-product-import / store-reconcile / tenant-backup | 2 each | TenantBackupJobData |
| store-maintenance | 1 | (inline) |
| inbox-send | default 1 | InboxSendJob |
| import | default 1 | ImportJob |
| media | default 1 | MediaJob |
| marketing | default 1 | MarketingJob |
| order-sms | default 1 | OrderSmsJob |
| courier-settlement-import | default 1 | CourierSettlementImportJob |
| backup | default 1 | BackupJobData |
| security-events | default 1 | EventJobData |
| security-aggregate | default 1 | — |
| metering (STORAGE_GAUGE_QUEUE) | default 1 | — |

Store sync processors also carry BullMQ limiters (e.g. stock-sync
30/1000ms, maintenance 2/1000ms) — see `sync.processors.ts`.
Payload field lists: `job-payload-types.csv` (63 types).
No queues in saas-api or auth-service.

## Schedulers — no cron framework

Zero `@Cron`. 44 sites: tenant 31, saas-api 10, auth 3 — all `setInterval`
runners (billing jobs, tenant purge/lifecycle, provisioning sweep, TLS
health, usage metering, inbox stuck-send sweep, media retention, rollup
refresh, tracking reconciler/retention/outbox relay, security cleanup,
cache cleanup, tenant-registry sync…) plus BullMQ repeat jobs
(backup schedules are per-tenant cron expressions parsed with cron-parser
in `backup.service.ts`). Each needs a leader/lock decision in Rust —
today they run on tenant-api/saas-api processes, so multi-replica safety
must be verified per scheduler during port.

## WebSocket — Socket.IO, 2 gateways (tenant-api)

- `/tenant` namespace (tenant-events): emits `tenant.ready`,
  `tenant.reauth`, `tenant.invalidate`.
- `/inbox` namespace, path `/api/socket.io`, **websocket transport only**
  (no polling), 64KB max buffer, 25s ping: subscribe `conversation:join`,
  `conversation:leave`, `presence:heartbeat`, `presence:request`,
  `message:send`, `typing`, `read`, `resume`; emits `inbox.ready`,
  `inbox.reauth`, `inbox.typing`, `inbox.viewer-evicted`,
  `inbox.viewer-request`. Rooms: per-tenant admin room +
  `${tenantId}:${conversationId}` conversation room.
- Redis Socket.IO adapter for cross-replica rooms/presence
  (`inbox-redis-io.adapter.ts`), in-memory fallback.
- Note: clients speak Socket.IO protocol — Rust gateway must either
  implement Socket.IO/Engine.IO wire compatibility or frontend/Flutter
  clients change. This contradicts "frontend unchanged" unless compat
  layer is built; flag for Batch 3 design (see gaps).

## Env vars (names only)

Code-referenced: tenant-api 107, saas-api 88, auth 16, go-api 20.
docker-compose environment blocks: tenant-api **1,388** names (shared
`&tenant-api-env` anchor; tenant-worker merges it + 4 overrides),
saas-api 205, auth 37, go-api 19, caddy 19, realtime-fanout 4.
Root `.env.example`: 1,488 names. The compose tenant-api block is the
de-facto env contract — Rust binary must accept the same names/defaults;
most are feature flags / closure toggles from the Drizzle migration era
and can be pruned only deliberately, per name, at cutover.

## External integrations (from code + hosts)

- Meta: graph.facebook.com / www.facebook.com / connect.facebook.net
  (Messenger, Instagram, WhatsApp), business-api.tiktok.com (TikTok).
- Couriers: Pathao (merchant.pathao.com, api-hermes.pathao.com),
  Steadfast/Packzy (portal.packzy.com), RedX (openapi.redx.com.bd),
  Carrybee (developers/merchant/sandbox.carrybee.com). 56 files reference
  courier providers.
- Payment gateways: bKash PGW + PipraPay controllers/services in
  `gateways/` (manual/bank gateways config-driven).
- Stores: WooCommerce + Shopify + custom-bridge providers
  (`stores/providers/`), webhook HMAC verification.
- SMS: sms.automas.com.bd (+ MiMSMS/BulkSMSBD/UmmahHostBD adapters per
  memory; verify in code during port), SMTP (lettre equivalent),
  Google OAuth (accounts.google.com, oauth2.googleapis.com),
  Google Ads (googleads.googleapis.com), Hetzner/DigitalOcean/Vultr APIs
  (platform provisioning), Unsplash images, GA.
- Full host list with file references: `integration-hosts.csv`.

## Gaps / uncertainties (labeled, not guessed)

1. Better Auth internal endpoints under `/api/better-auth/*` are
   plugin-generated; exact endpoint list needs runtime OpenAPI/route dump
   from the auth service (Batch 6 / auth lane).
2. Global guard/interceptor/pipe chain not flattened per route; only
   explicit decorators captured. Permission semantics of `Roles`/
   `RequiresFeature` need the guard implementations as spec.
3. `job-adds` only captures literal `add('name', {...})`; most producers
   use typed helper methods/constants — payload truth is
   `job-payload-types.csv` + processor `Job<T>` types.
4. Inline payload shapes for store-sync processors (no named Job type)
   not field-extracted.
5. Scheduler intervals are expressions/env-driven; exact periods need
   per-site reading (`schedulers.csv` gives file:line + context).
6. Socket.IO wire protocol vs native WS decision (above) — biggest
   contract risk in realtime; needs explicit design before Batch 3.
7. Dynamic routes: Bull Board dashboard registration in tenant-api main
   (path not captured), Fastify raw hooks, Caddy-level routing rewrites
   (e.g. `/api/better-auth/*` → auth) live outside Nest controllers.
8. Env defaults/required-ness not captured (names only, by design);
   compose defaults must be transcribed during scaffold.
9. Duplicate `GET /api/gateways/:code` — registration-order winner unverified.
10. Go service is dark; whether its 17 routes have Node equivalents for
    every path (parity source) needs diffing against tenant-api webhooks
    during Batch 3.
