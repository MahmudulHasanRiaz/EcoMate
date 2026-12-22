# Staging parallel stack + Node baseline runbook (PLAN §11–§14)

State: PREPARED only. Nothing here is deployed. Production stays Node.
Order matters: baseline first, shadow second, compare third — a Rust
number without a Node number from the same script/seed/caps is not a
claim (PLAN §12, performance gate p95 ≥30% better + RAM ≥40% lower).

## 1. Preconditions (Boss / staging host)
- Staging stack healthy on Node; note image digests + DB/Redis names.
- Confirm staging network name for compose `STAGING_NETWORK`
  (Portainer → staging stack → network). Confirm Postgres headroom:
  shadow pools add ≈49 worst case vs 240/300 budget (ENV-PARITY.md).
- Read-only DB role for shadow reads; separate write role only for
  synthetic-tenant write corpus. Provider credentials (Meta/courier/
  payment) are NOT copied to shadow env — shadow never calls providers.
- Rust images from rust-ci at a green commit, pinned by digest in
  compose (replace `rust-REPLACE_WITH_CI_SHA`); base-image digest pin
  TODO in Dockerfile must close before first push of images.

## 2. Seed synthetic tenant (once)
1. `psql <platform> -f seed/seed-parity-tenant.sql` platform section,
   `psql <tenant> -f …` tenant section. Read the §0 column printout;
   complete the marked operator TODOs (Subscription/plan link, Coupon)
   from live columns — never guess, fix script + re-run (idempotent).
2. Create staff user via staging console/auth; orders/inbox/money edge
   rows via API write corpus against parity-seed only.
3. Fill `seed/seed.json` on host from `seed.json.example` (cookie is a
   secret; never commit).

## 3. Node baseline (before Rust shadow serves anything)
Same host class, same seed, caps on. Record per run: git SHA + image
digest, p50/p95/p99, RPS, error %, container CPU/RAM
(`docker stats --no-stream` sampled during steady stage), DB
connections (`pg_stat_activity` count by application_name), Redis ops.
```
k6 run -e BASE_URL=http://127.0.0.1:<node-tenant-port> \
       -e TENANT_HOST=parity-seed.<staging-domain> \
       -e STAFF_COOKIE='<staging staff cookie>' \
       load/tenant-journey.k6.js        # reads only
# repeat with -e INCLUDE_WRITES=1 (synthetic tenant), then clean orders
```
Run reads 3×, take median p95. Inbox webhook burst + WS fanout +
import parse scenarios are PLAN §12 items still to script — baseline
table marks them NOT MEASURED, never zero.

## 4. Rust shadow up (parallel, Node intact)
```
cp env/*.env.example env/*.env   # fill on host, staging values only
docker compose -f docker-compose.rust-staging.yml up -d   # no auth profile
curl -s 127.0.0.1:14000/api/health; curl -s 127.0.0.1:14100/api/health
curl -s 127.0.0.1:14001/api/health   # worker: consuming:false expected
```
Health green ≠ parity. Registry poller must show parity-seed tenant;
unknown host must 403 `TENANT_CONTEXT_REQUIRED`; no-session staff
route must 401. Any other result stops the run.

## 5. Shadow diff, then load compare
```
cargo run -p ecomate-parity -- --node http://127.0.0.1:<node-port> \
  --rust http://127.0.0.1:14000 --corpus landing/rust/parity/corpus \
  --seed seed/seed.json --json            # reads; diffs logged
# writes only after read diff = 0: add --include-writes --node-db/--rust-db (read-only roles)
k6 run -e BASE_URL=http://127.0.0.1:14000 … load/tenant-journey.k6.js
```
Gate table per scenario: Node p50/p95/p99/RAM vs Rust same. Module
tick in PARITY-LOG only on corpus pass + isolation + money suites.
Worker queue claim (later, per queue): stop Node processor for that
queue on staging → set claim opt-in → produce Node-shaped jobs →
verify consume/retry/DLQ → only then next queue. Auth shadow last:
`docker compose --profile auth-shadow up -d rust-auth-shadow`, format
proof both directions, no client traffic.

## 6. Abort / rollback (shadow)
Shadow rollback = `docker compose -f docker-compose.rust-staging.yml down`
(Node untouched throughout). Abort load on error-rate threshold,
staging DB connection pressure, or any diff touching money/isolation
(DEC-25 class: pause that part, report, do not push through).
Breakpoint/heavy load: separate host, cost decision with Boss first.
