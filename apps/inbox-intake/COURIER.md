# Courier webhook intake in go-api — contract, canary, rollback

Go is the courier **intake front door only**: resolve tenant from
Host → verify → durable ledger insert → ack. The Node
`CourierWebhookService` stays the **processor**, driven by the
claim-poll consumer over the ledger. No courier business logic
(order advance, returns, COD, settlement) lives in Go.

**Dark by default, double-dark:** `COURIER_WEBHOOK_GO_ENABLED=false`
registers no courier routes in Go, the Caddy courier handles still
point at `tenant-api:4000`, and the Node consumer does not poll
(`COURIER_WEBHOOK_CONSUMER_ENABLED=false`). Deploying this code
changes nothing observable.

## Flow

```
POST {tenant-host}/api/webhooks/courier/{steadfast,pathao,redx,carrybee}
  → Caddy tenant :443 block, per-courier handle (above /api/* catch-all)
  → go-api:4300
      1. read raw body, cap COURIER_WEBHOOK_MAX_BODY_BYTES (1MiB) → 413
      2. resolve tenant from Host: platform-api
         GET /api/internal/tenants/resolve-host?host=
         unknown/platform/reserved host → generic 404 (bucketed)
         platform failure → 503 (courier retries)
      3. allowlist (COURIER_WEBHOOK_GO_TENANT_IDS): not listed →
         forward byte-verbatim (body, headers, Host, query) to
         COURIER_WEBHOOK_FALLBACK_URL (tenant-api) and relay its
         response; forward failure → 503, never ack-drop
      4. load secrets under tenant GUC (pgx, ecomate_app, FORCE RLS)
         DB failure → 503
      5. verify per courier (below); MISSING/MISMATCH → rate bucket
         → 429 or generic 401 (+ WebhookAttempt row, no echo header)
      6. strict JSON-object parse; invalid → 400 + attempt row, no event
      7. ONE transaction: open WebhookAttempt (UNKNOWN_ERROR, no
         idempotency key) + CourierWebhookEvent PENDING
         ON CONFLICT (tenant_id, courier, "dedupeKey") → duplicate
         ack + duplicate attempt row, no second event
      8. ack Steadfast/RedX 200, Pathao/Carrybee 202
         (+ echo headers, auth-passed only)
  → async: tenant-worker consumer claims PENDING (SKIP LOCKED,
    batch 100 draining, parallel across consignments, serial
    within one; WORKER_MODE=api does not run it), runs the
    existing Node handler,
    completes the attempt row, marks PROCESSED / retry / DEAD
```

Durable-before-ack is the invariant: no ledger row, no ack (503).
A crash anywhere after step 7 loses nothing; the consumer retries
from the ledger.

## Verification parity (Node controller is the source of truth)

| Courier | Proof | Secret source | Ack |
|---|---|---|---|
| Steadfast | `X-Signature` HMAC-SHA256 hex over raw body (Bearer alone never accepted) | Any `CourierCredentialSet` `webhookSecretEnc` (AES-256-GCM, booking dispatch's set first, undecryptable set skipped), then legacy `CourierCredentials.webhookSecret` | 200 |
| Pathao | `X-PATHAO-Signature` verbatim, constant-time | Legacy row only | 202 + `X-Pathao-Merchant-Webhook-Integration-Secret` echo (tenant `pathaoIntegrationSecret` or published constant), **only after auth passes** |
| RedX | `X-RedX-Signature` HMAC hex if present, else `?token=` verbatim; present-but-wrong HMAC never falls back to token | Legacy row, else env `REDX_WEBHOOK_SECRET` (stored wins) | 200 |
| Carrybee | `X-Carrybee-Webhook-Signature` and/or `X-CB-Webhook-Integration-Header` verbatim; both arriving ⇒ both must match | Legacy row only | 202 + `X-CB-Webhook-Integration-Header` echo of the secret itself, **only after auth passes** |

Owner-locked behaviours preserved:

- **UNCONFIGURED = fail closed.** No secret configured ⇒ rejected
  401 (generic body, no echo headers), loud log, detail persisted as
  `authResult` on the attempt row. Unverified webhooks are never
  accepted (2026-12-11 security fix, Node parity).
- **Dedupe is the sender's `Idempotency-Key` only** (trimmed,
  stored as `dedupeKey`). Keyless deliveries are never deduped —
  no body-hash dedupe, no Redis marker before insert. Replay ⇒
  200/202 `{status:'success',message:'Duplicate webhook ignored',duplicate:true}`.
- Success body is generic `{status:'success',message:'Webhook received'}`
  (async: the per-handler message no longer exists at ack time).
  Status + echo headers are the courier-facing contract.
- Auth failures stay synchronous 401
  `{statusCode:401,message:'Invalid webhook signature',error:'Unauthorized'}`.
- Query string and auth headers are **never stored or logged**
  (RedX `?token=`, verbatim secret headers). Attempt `path` has no
  query. `rawBody`/`payload` retain the exact body for replay.
- Pathao/RedX/Carrybee multi-account secrets are **not** honoured
  here, exactly as Node today — that is a separate product change,
  not a migration side effect.

Deliberate differences from the synchronous Node path (design
decisions D1/D3/D4, Boss-approved at flip time):

- Order-not-found / payload-invalid are no longer answered
  synchronously: the courier gets 200/202 and the failure lands on
  the attempt row + event `DEAD` (replayable), instead of a
  non-retried 4xx losing the event.
- **Verified traffic is never rate-limited.** The
  `courier_webhook` bucket (burst 20, refill 60/min per IP, key
  `rl:{RATE_LIMIT_TENANT}:courier_webhook:unknown:bucket:ip:{ip}`)
  is consulted only on auth failure / unknown host. Node's pre-auth
  guard can 429 verified bulk bursts; Go does not.
- Invalid/non-object JSON after auth passes ⇒ 400 (Node: Fastify
  400 for malformed JSON, 500 for non-object). Object/array id
  fields extract as empty instead of `"[object Object]"`.
- Unknown host ⇒ generic 404 (Node tenant guard: 403). No oracle
  either way; no attempt row (no tenant).

## Env flags (all dark by default)

| Variable | Default | Meaning |
|---|---|---|
| `COURIER_WEBHOOK_GO_ENABLED` | `false` | Register courier routes in Go |
| `COURIER_WEBHOOK_GO_TENANT_IDS` | empty | Canary allowlist: comma UUIDs or `*`. Empty = nobody (all forwarded). Invalid entry = boot error |
| `COURIER_WEBHOOK_FALLBACK_URL` | `http://tenant-api:4000` | Verbatim-forward target for non-allowlisted tenants |
| `COURIER_WEBHOOK_MAX_BODY_BYTES` | `1048576` | Body cap |
| `COURIER_WEBHOOK_RATE_BURST` / `COURIER_WEBHOOK_RATE_LIMIT_PER_MIN` | `20` / `60` | Unverified-traffic bucket |
| `REDX_WEBHOOK_SECRET` | empty | Existing Node env name; stored secret wins |

Fail-closed boot when enabled: requires `APP_ENCRYPTION_KEY`
(Steadfast set decrypt), Redis (shared bucket),
`INTERNAL_SERVICE_SECRET` (host resolution), and
`TENANT_DATABASE_URL` (no memory-store mode — the ledger must be
durable). Host resolution caches positive 60s / negative 2s and
never serves stale past TTL.

## Metrics / logs

`courier_webhook_total{courier,outcome}` with outcome
`accepted|duplicate|auth_failed|rate_limited|unconfigured|unknown_host|forwarded|error`,
plus `courier_webhook_insert_seconds_sum/_count{courier}` on the
internal metrics listener. Structured logs carry `correlationId`,
courier, tenantId, consignmentId — never secrets, query strings,
or raw bodies. Consumer lag = oldest PENDING `receivedAt`; watch
DEAD count and attempt outcomes against the pre-flip baseline.

## Canary

Caddy flips are per-courier but all-tenant (one tenant block), so
per-tenant canary happens in Go via the allowlist + verbatim
forward. Order (design §6): migration + resolve-host + Go dark +
consumer dark → consumer on (no events yet) + Caddy handles added
pointing at tenant-api → `COURIER_WEBHOOK_GO_ENABLED=true`,
allowlist = one test tenant, flip **one** courier handle (RedX
first: single secret, no echo; Steadfast last: multi-set decrypt)
to `go-api:4300`, rebuild caddy image, redeploy → verify event →
processed, attempt completed, order/dispatch state identical to
the Node path, duplicate replay deduped, bad sig 401, echo headers
correct → widen allowlist, then `*`, repeat per courier.

## Rollback

Per courier: flip the Caddy handle back to `tenant-api:4000`,
rebuild + redeploy caddy. New deliveries take the Node synchronous
path immediately. **Keep the consumer enabled** until
`CourierWebhookEvent` PENDING/PROCESSING = 0 for that courier.
Ledger and attempt rows stay (audit); no data migration back. Go
flag off after drain. Drain-first (allowlist → empty, wait
PENDING=0, then flip Caddy) avoids even per-consignment ordering
across the seam.

## Code map

| File | Role |
|---|---|
| `internal/courier/courier.go` | Types, verify primitives, per-courier authenticate, meta extraction, allowlist |
| `internal/store/courier.go` | pgx secrets load (GUC), atomic event+attempt insert, attempt record |
| `internal/httpapi/courier.go` | Handlers, forward-verbatim, ack/echo/status discipline |
| `internal/platform/platform.go` | `ResolveHost` + cache |
| `internal/ratelimit/ratelimit.go` | `Policy.Name/Tier`, `CourierPolicy()` |
| `internal/config/config.go` | Flags + fail-closed validation |
| `testdata/courier/*.json` | Synthetic corpus (meta extraction pinned) |
