# EcoMate — Architecture Governance

Boss rule, 2026-12-04. This applies to the **whole project** — every
app, service, package, script and doc — not only the NestJS layer.
No agent and no developer may break the organised structure to get a
task done faster. If a change cannot be made inside this structure,
stop and raise it; do not improvise a shortcut around it.

Read with: `docs/remaining-work-roadmap.md`,
`docs/tenant-admin-redesign-spec.md`, `docs/local-agent-prompt.md`,
`docs/deployment-guide.md`.

## 1. Organised structure, always

- Every part of the project stays organised: clear ownership, clear
  place for every file, no dumping grounds, no orphan code.
- New code goes where the existing structure says it belongs. If no
  place exists, create the proper place first (named, bounded,
  documented) — never park code in an unrelated module "for now".
- Dead/legacy code is removed, not repaired or left to rot beside
  its replacement. A replacement is finished only when the old path
  is gone or explicitly kept with a written reason and expiry.
- Consistency beats cleverness: follow the patterns already in the
  codebase (naming, layering, error handling, config, logging)
  unless the change deliberately replaces a pattern everywhere it
  applies, in the same scope, with docs updated.

## 2. Feature-first boundaries

- Organise by feature/domain first, not by technical type alone.
  A feature owns its UI, API surface, domain logic, data access,
  tests and docs-facing contracts as one bounded unit.
- Features talk to each other only through declared contracts
  (public API, events, shared types) — never by reaching into
  another feature's internals, tables, or private files.
- Cross-cutting concerns (auth, tenancy, billing, audit, media,
  notifications) live in the shared core (below), not copied into
  each feature.

## 3. Shared core

- Truly shared code lives in one shared core per layer (shared
  packages / core modules), with one owner and one implementation.
  Duplicating a helper, type, constant or rule in a second place is
  a defect, not a convenience.
- The shared core stays small and stable: domain rules that several
  features depend on belong there; feature-specific logic does not.
- Changes to the shared core are high-blast-radius: check every
  consumer, run the full affected gate set, and update contracts
  and docs in the same change.

## 4. Contracts and versioning

- Every boundary is a contract: HTTP APIs, events/messages, shared
  types, DB schema, config keys, file formats. Contracts are
  explicit, typed where the stack allows, and documented.
- Breaking a contract requires versioning (e.g. API v1/v2) or a
  migration path that keeps existing clients — including Flutter
  apps already in the field — working. Silent breaking changes are
  forbidden.
- Additive change is preferred: new optional fields/endpoints over
  changing the meaning of existing ones.
- Internal refactors must not leak: if the contract does not
  change, consumers must not need to change.

## 5. Tenant isolation (non-negotiable)

- EcoMate is multi-tenant: every data path, cache key, file/media
  path, queue job, realtime channel and AI context is tenant-scoped
  by construction, not by remembering to add a filter.
- Tenant identity comes from the established mechanism (host/org/
  session), never from client-supplied ids trusted blindly.
- Any new feature must state how tenant isolation is enforced and
  tested (including cross-tenant negative tests) before it is
  considered done. A leak between tenants is a critical defect.
- Platform-level configuration and tenant-level behaviour stay
  explicitly separate; neither may silently override the other.

## 6. Future-proof, maintainable, scalable

- Design for the next step without building it early: extension
  points where growth is known (new channels, providers, modules,
  apps), no speculative frameworks where it is not.
- Easy maintenance is a requirement: a new developer/agent must be
  able to find where a thing lives, why it works that way, and how
  to change it safely — from the structure and docs alone.
- Scalability is designed in, measured, and honest: pagination,
  indexing, caching, queues and backpressure where volume demands
  it; no unbounded queries, no N+1 by default, no "works on test
  data" as proof. Accuracy is never traded for speed (e.g. stock
  must always show the true amount).
- Every feature scope gets an explicit Rust/Go evaluation: if
  Rust/Go improves performance, accuracy, or server-resource use,
  rewrite/extract that scope — even if it already exists in
  NestJS — and finish it fully. Core business logic stays in
  NestJS + Fastify unless that evaluation says otherwise.
- Config-gated features are built with their conditional logic and
  hidden at runtime when unconfigured — never skipped because
  configuration does not exist yet.

## 7. Tests and gates

- No change is done on syntax alone. Before push: parse/syntax
  every changed file, run the full relevant test suites (backend
  Jest, admin `npm run typecheck` + `npm run build` + Vitest when
  deps allow — bare `tsc --noEmit` in `apps/admin` checks nothing),
  and grep for old expectations of changed behaviour.
- New behaviour gets tests at the right level (unit for rules,
  integration for contracts/isolation, live staging proof for
  user-visible flows). A green build is not live proof.
- Do not pause after a failed build: inspect the failure and fix
  it. Do not weaken a gate, delete a failing test, or loosen a
  check to get green without recording why.

## 8. Docs update in the same change

- When structure, contracts, deploy model, or decisions change,
  update the relevant doc in the same commit (`docs/` roadmap,
  specs, `docs/deployment-guide.md`, this file). Stale docs are a
  defect.
- Decisions are recorded with date and decider; recommendations
  are labelled as recommendations, never written as decided.
- Every agent/developer handoff states: what changed, which
  contracts/structure it touches, exact gate results, and anything
  not verified.

## 9. Hard do-nots

- No breaking the organised structure for speed; no god files/
  modules, no circular dependencies, no copy-paste features.
- No secrets in chat, files, or commits; auth/config through the
  console UI, never Portainer env, unless Boss explicitly decides.
- No feature branches (only `main` + `staging`), no production
  deploy without Boss order, no touching single-tenant
  `ecomate.bd` DNS, no reviving removed legacy (e.g. Capacitor;
  storefront PWA stays).
- No dropping/renaming/re-routing existing features, routes,
  permissions or data without explicit Boss approval.

## 10. Scalability and launch readiness (aggressive market, 2026)

Boss rule, 2026-12-04: EcoMate launches into an aggressive market.
"Launch first, break, then fix" is not acceptable. Scale, failure
and cost behaviour are designed and proven **before** launch and
before any feature is called production-ready. A feature that only
works at test volume is not done.

### Capacity targets first

- Every launch/feature plan states explicit capacity targets before
  building: tenants, concurrent users, requests/sec, orders/day,
  messages/day, webhook bursts, media volume, and the headroom
  multiple (design for a stated multiple of expected peak, not for
  average load). Targets are recorded in the roadmap/spec, with
  the assumptions behind them.
- No unbounded work anywhere: every list is paginated (cursor
  where volume demands), every query indexed for its access path,
  every loop/batch bounded, every external call timed out.
  "Works on test data" is never capacity proof.

### Queues, backpressure, idempotency

- Anything slow, bursty or third-party-bound (webhooks, sync,
  messaging, media, imports, notifications, AI) goes through a
  queue with bounded concurrency, retry with backoff + jitter,
  dead-letter handling, and visible backlog/age metrics.
- Backpressure is explicit: when downstream is saturated, shed or
  defer load by policy (never unbounded in-memory growth, never
  silent drops). Order intake and other revenue paths are the last
  thing ever shed, and only by a written policy.
- Every write that can be retried — webhooks, payments, order
  ingest, message send, AI actions, job handlers — is idempotent
  (dedupe keys, unique constraints, safe replays). Duplicate
  delivery must never duplicate orders, charges or messages.

### Caching and CDN

- Cache deliberately: CDN/edge for storefront and media, HTTP
  cache headers/ETags, app-level cache with tenant-scoped keys,
  explicit TTLs and invalidation paths. A cache without an
  invalidation story is a correctness bug.
- Accuracy beats cache speed: stock, price, balance and order
  state are never served wrong from cache; where caching is used,
  staleness bounds are stated and enforced.

### Database

- Indexes are designed with the query, not added after pain:
  every hot query has a supporting index; slow-query logging and
  `pg_stat_statements`-style review are part of operations.
- Connection pooling is sized and bounded per service; no service
  may exhaust the pool for others. Long transactions and
  lock-heavy migrations are planned (online/concurrent where
  possible, rehearsed on staging-sized data).
- Growth path is written down before it is needed: table-size
  watchlist, archival/retention policy, and the partitioning/
  sharding trigger points (by tenant/time) with the migration
  approach. Reaching a trigger without a plan is a defect.

### Tenant fairness and rate limits

- One tenant must never starve or break others: per-tenant rate
  limits, queue fairness/concurrency caps, and resource quotas on
  every shared path (API, webhooks, sync, messaging, AI, media).
- Limits are console-configurable and tied to plan/add-on
  entitlements; limit behaviour (reject, defer, degrade) is
  explicit and user-visible, never a mysterious failure.
- Abuse protection is built in: auth throttling, OTP/SMS/email
  burn protection, webhook signature verification, payload size
  limits, bot/scraping controls on public surfaces.

### Observability, SLOs, alerts

- Every service emits structured logs, metrics and traces with
  tenant/request correlation ids; secrets and PII never logged.
- Core journeys (login, storefront browse, checkout/order,
  webhook ingest, inbox send/receive, POS sale) have stated SLOs
  (availability + latency) and dashboards; alerts fire on SLO
  burn, queue age, error rate, saturation and cost anomalies —
  before users report them.
- Health/readiness checks reflect real dependencies; a green
  process with a dead dependency must not report healthy.

### Failure isolation and graceful degradation

- Failure of one tenant, provider, channel or downstream service
  must not cascade: timeouts, circuit breakers, bulkheads and
  per-provider isolation on every integration.
- Degradation is designed: stale-but-labelled data over raw
  errors, queued retry over lost work, read-only over down.
  Classified user-facing errors (offline / IP-block / session /
  permission / upstream) — never raw status codes.

### Rollout and rollback

- Every release has a rollout plan (staged/canary where risk
  warrants, feature flags for risky behaviour) and a rehearsed
  rollback: previous image, config and migration state must be
  restorable within a stated time. Migrations are
  backward-compatible within a release window (expand → migrate →
  contract) so rollback never requires data loss.
- Deploys are verified live (service task timestamps, real user
  journey), not assumed from a green pipeline.

### Backups and disaster recovery

- Automated encrypted backups with stated RPO/RTO, stored
  separately from the primary, and **restore drills** actually
  performed and recorded — an untested backup is not a backup.
- DR runbook covers DB loss, host loss, provider loss and
  credential compromise, with owners and order of operations.

### Security

- Least-privilege everywhere, encrypted secrets/tokens at rest,
  never rendered back; tenant isolation negative tests (§5) are
  part of launch gates, not optional.
- Dependency and image vulnerability scanning in CI; critical/
  high findings block release unless Boss accepts the risk in
  writing. Auth/session/OTP flows get abuse-case tests.

### Cost guardrails

- Unit economics are measured per tenant/feature (compute, DB,
  storage, bandwidth, SMS/email, AI): cost dashboards, per-tenant
  cost attribution, and alerts on cost anomalies.
- Prepaid balances/quotas fail closed with explicit behaviour;
  no feature may create unbounded third-party spend (AI, SMS,
  media processing) without a cap and an owner.

### Pre-launch proof gates (all required)

Before production launch — and before any major feature launch —
record evidence for each, on staging or a staging-like
environment with production-shaped data volume:

1. Load test at stated peak × headroom multiple; latency/error
   SLOs held.
2. Soak test (sustained load) with no leak/degradation trend.
3. Burst test (webhook/order/message spikes) with queue drain
   time measured.
4. Chaos/failure drills: kill a service, a worker, the DB
   connection, a provider — isolation and recovery proven.
5. Rollback rehearsal and backup restore drill, timed.
6. Tenant-isolation and abuse/rate-limit tests passing.
7. Dashboards/alerts verified by firing test alerts.
8. Cost per tenant/order/message measured against pricing.

Missing evidence = not launch-ready, whatever the feature state.

## 11. Database guide (Postgres)

### Extensions — only where/when justified

Extensions are installed by migration, per database, only when a
feature actually needs them — never "just in case", never by hand
on a live DB. Current state: backend baseline installs `pg_trgm`
only. Roadmap for the rest:

- `pgcrypto` — when DB-side UUID generation / digest / encryption
  helpers are needed (e.g. `gen_random_uuid()` defaults,
  token hashing at rest). App-side crypto stays preferred for
  secrets; pgcrypto never becomes a reason to store plaintext.
- `pg_trgm` — fuzzy/partial text search (product, customer,
  order search): trigram GIN indexes on searched columns.
  Already in backend baseline; use it instead of `ILIKE '%…%'`
  table scans.
- `unaccent` — only together with search that must ignore
  accents/diacritics (pair with pg_trgm, e.g. an unaccented
  generated/indexed search column). Not a standalone install.
- `pg_stat_statements` — operations observability: enabled on
  staging/production DBs (requires preload config + restart, so
  plan it with the deploy), reviewed regularly for slow/heavy
  queries. This is how index decisions get evidence (§10).
- `pgvector` — only when AI/knowledge-base retrieval lands
  (Unified Inbox V2): embeddings stored tenant-scoped, vector
  index (HNSW/IVFFlat) sized/tuned by measured recall/latency,
  never cross-tenant retrieval. Not before V2 needs it.
- `PostGIS` — only if a real geo feature ships (delivery zones,
  distance search, rider tracking). No geo feature, no PostGIS.
- `TimescaleDB` — only if time-series volume (metrics, events,
  analytics) is **measured** to outgrow plain Postgres with
  partitioning/retention. Measured first, adopted second;
  never pre-emptively.

Adding any extension requires: migration, staging proof it
installs on the real image/host, backup/restore compatibility
check, and a docs note here.

### Indexing rules

- Tenant-first composites: on tenant-scoped tables, indexes lead
  with `tenant_id` (or the tenant key), then the filter/sort
  columns in query order — e.g. `(tenant_id, status, created_at)`.
  A query that filters by tenant must never scan other tenants.
- Every hot query ships with its index in the same change.
  Prove it with `EXPLAIN (ANALYZE, BUFFERS)` on
  production-shaped data volume: index scan, sane row estimates,
  no sequential scan on a large table, no sort spill on hot
  paths. Attach the plan evidence to the handoff for hot paths.
- Partial indexes for hot subsets (open/pending/active rows,
  non-null columns); GIN for trigram/JSONB/array containment;
  expression indexes only when the query expression matches
  exactly. Unique constraints double as indexes — do not
  duplicate them.
- Index cost is real: every index slows writes and takes space.
  No speculative indexes; each one names the query it serves.
- Foreign keys get indexes unless proven unnecessary; join and
  cascade paths are checked, not assumed.

### Migrations

- Index creation on existing large tables uses
  `CREATE INDEX CONCURRENTLY` (outside a transaction block;
  Prisma migrations needing this are split accordingly) so
  writes are not blocked. Small/new tables may index inline.
- Migrations are backward-compatible within a release window
  (expand → migrate → contract, §10), rehearsed on
  staging-sized data, with lock time measured. Long locks on
  hot tables in production are forbidden without a Boss-approved
  maintenance window.
- Data backfills are batched, idempotent, resumable and
  tenant-fair; never one giant cross-tenant UPDATE (tenant
  guard/RLS rules still apply — see the 2026-12-04 backfill
  incident).

### Maintenance

- Autovacuum/autanalyze stay on and are tuned per hot table
  (scale factors lowered where churn is high); vacuum/analyze
  health, dead tuples, table/index bloat and transaction-id age
  are monitored with alerts before they become incidents.
- After bulk loads/backfills: `ANALYZE` affected tables; verify
  planner stats before calling it done.
- Unused-index review on a schedule (e.g. monthly, from
  `pg_stat_user_indexes`): drop indexes with no scans over a
  full business cycle, concurrently, one batch at a time, with
  the review recorded. Duplicate/overlapping indexes are merged.
- Slow-query review from `pg_stat_statements` on the same
  cadence: top queries by total time get index/query fixes or a
  written acceptance. Results feed §10 capacity evidence.

