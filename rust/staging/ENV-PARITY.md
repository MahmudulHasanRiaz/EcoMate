# Env parity — Rust shadow stack (PLAN §9)

Rule: same env var names, same defaults, fail-closed on missing required
secrets, build-once env-only. The Rust shadow stack copies Node staging
values 1:1 except the shadow deltas marked ★. Values live only in
Portainer env/secrets or host env files — never in git/image/logs.
`env/*.env.example` lists names only; fill on the staging host.

Full Node inventories (Batch 0, main `69d487c`): tenant-api 107 code
vars, saas-api 88, auth 16 (`inventory/env-vars.csv`); compose anchors
carry far more (tenant-api 1,388 shared-anchor names) — the shadow
stack does NOT need the full anchor, only vars the Rust binary reads
plus Node-parity vars its modules consult. Grow the list per module
tick; a missing required secret must fail boot, never default.

## rust-tenant-api (PORT 4000 → host 14000)
Required: `TENANT_DATABASE_URL` (fallback `DATABASE_URL`) — shadow
reads use a READ-ONLY role (§RUNBOOK 2); write corpus needs the
synthetic-tenant write role, separate file, Boss-approved.
`REDIS_URL` (or `REDIS_HOST`/`REDIS_PORT`/`REDIS_PASSWORD`) — same
staging Redis; cache keys are versioned `t:{tenant}:v{n}:…`, shadow
must not flush or SCAN. `INTERNAL_SERVICE_SECRET` (registry poll +
internal routes), `PLATFORM_API_URL` ★ (Rust saas shadow first, Node
staging until then), `AUTH_INTERNAL_URL`/`AUTH_SERVICE_URL` (Node auth
on staging — auth stays Node until last cutover), `SAAS_PRIMARY_DOMAIN`,
`SAAS_BASE_DOMAINS`, `SAAS_CUSTOM_DOMAIN_CNAME`, `NODE_ENV=staging`,
`LOG_LEVEL`. Absent on purpose: `DEFAULT_TENANT_ID/SLUG` (real host
resolution only), all payment/courier/Meta live credentials (shadow
never calls providers; webhook intake stays Node).

## rust-saas-api (PLATFORM_PORT 4100 → host 14100)
Required: `PLATFORM_APP_DATABASE_URL` (empty falls through to
`PLATFORM_DATABASE_URL`), `INTERNAL_SERVICE_SECRET`,
`AUTH_INTERNAL_URL`/`AUTH_SERVICE_URL` (Node auth), `NODE_ENV=staging`,
`LOG_LEVEL`, domain vars as above. Audit sink is log-only today —
durable audit rows owed before saas cutover, noted in coverage doc.

## rust-worker (health host 14001)
Required: `TENANT_DATABASE_URL`, `REDIS_URL` (+host/port/password
form), `WORKER_MODE`, `NODE_ENV=staging`. Claim opt-ins
(`WORKER_RUST_EMAIL=relay` + platform relay env) ABSENT by default:
health must read `consuming:false, claimedQueues:[]`. Each queue claim
is a separate staging decision with Node processor for that queue
stopped first (BullMQ wire-compatible, but two consumers = split work).

## rust-auth-shadow (AUTH_PORT 4200 → host 14200, profile-gated)
Required: `AUTH_DB_URL` (fallback `AUTH_DATABASE_URL`),
`BETTER_AUTH_SECRET` (staging copy — format proof needs the real
staging secret; handle as secret, never log), `INTERNAL_SERVICE_SECRET`,
`NODE_ENV=staging`. Shadow issues no cookies to clients; proof is
Node-issued cookie/hash verifies in Rust AND Rust-issued verifies in
Node (AUTH-DESIGN bidirectional gate), on staging accounts only.

## Pool budget check (PLAN §4)
Ceiling 240 of max_connections 300. Shadow adds: tenant pool 20 +
saas 5 + worker (tenant pool) + auth 4 ≈ +49 worst case beside Node
staging. Verify staging Postgres headroom BEFORE first boot; shrink
shadow pools via the same Node pool env names if headroom is tight —
never raise max_connections for shadow.
