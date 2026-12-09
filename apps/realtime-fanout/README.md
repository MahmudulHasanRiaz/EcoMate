# realtime-fanout (DARK — not deployed, not routed)

Go stdlib-only SSE fanout sidecar for tenant-scoped realtime events
(order stream first). See `hub.go` header for the why.

## Enable sequence (each step reversible)
1. Deploy this service privately with `REALTIME_FANOUT_SECRET` (>=32 chars).
2. Backend: set `REALTIME_FANOUT_URL` + same secret → `OrdersEventService`
   dual-publishes (in-process SSE keeps working; publish is fire-and-forget).
3. Backend mints stream tokens (`sig = HMAC(secret, "stream.<tenantId>.<exp>")`,
   5-min exp) for authenticated staff; admin client switches EventSource
   to `GET /stream?tenantId=&exp=&sig=`.
4. Only then consider retiring the Nest SSE endpoint.

Caps: `FANOUT_MAX_CONNECTIONS` (20000), `FANOUT_MAX_PER_TENANT` (200).
Slow consumers are evicted, never block publishers. `GET /healthz` = stats.
