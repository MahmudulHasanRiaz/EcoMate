# realtime-fanout (DARK — 0 replicas, no live client)

Go stdlib-only SSE fanout sidecar for tenant-scoped realtime events
(order stream first). See `hub.go` header for the why.

Wiring (all dark until the flip below): compose service
`realtime-fanout` (no host port, `REALTIME_FANOUT_REPLICAS` default 0),
Caddy exact handle `/api/realtime/stream` -> `:4100/stream` on tenant
hosts, backend `GET /orders/stream/token` mint + dual-publish in
`OrdersEventService`, CI `go-quality-fanout` + `build-realtime-fanout`,
deploy service list entry (`REALTIME_FANOUT_IMAGE_TAG`).

## Token
`sig = hex(HMAC-SHA256(secret, "stream.<tenantId>.<userId>.<exp>"))`,
5-min exp, minted only for authenticated staff of that tenant
(`@Roles` + `requireTenantId()`; ids never client-supplied). Stream:
`GET /api/realtime/stream?tenantId=&userId=&exp=&sig=` (same-origin via
Caddy). Publish stays private: `POST /internal/publish`, HMAC over
`timestamp.body`, never routed publicly; `/healthz` likewise private.

## Flip sequence (each step reversible)
1. Boss provisions `REALTIME_FANOUT_SECRET` (`openssl rand -hex 32`)
   in the Portainer stack env — same value reaches tenant-api,
   tenant-worker and this service via compose. Never in git/chat.
2. Build Images dispatch: tick `realtime-fanout` (+ `backend`, `caddy`)
   → Deploy SaaS those services at the SHA. Still dark: replicas 0,
   mint 503s, admin on in-process SSE.
3. Set `REALTIME_FANOUT_REPLICAS=1` + `REALTIME_FANOUT_URL=
   http://realtime-fanout:4100`, redeploy stack. Backend dual-publishes;
   verify `/healthz` stats + a minted-token stream receives an order
   event for its tenant only (and a forged-tenant token 401s).
4. Admin client switches EventSource to the minted `streamPath`
   (re-mint on reconnect/expiry; fall back to `stream/updates` on 503).
5. Only then consider retiring the Nest SSE endpoint.

Rollback: replicas back to 0 / unset URL+secret — admin falls back,
in-process SSE was never removed. Never scale past 1 replica: the hub
is in-memory (needs Redis pub/sub before >1).

Caps: `FANOUT_MAX_CONNECTIONS` (20000), `FANOUT_MAX_PER_TENANT` (200).
Slow consumers are evicted, never block publishers. `GET /healthz` = stats.
