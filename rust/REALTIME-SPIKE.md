# Socketioxide parity spike — report (Batch 3 prep lane B, 2026-12-22)

## Versions (verified on crates.io)
- socketioxide **=0.19.1** exists (latest 0.19.2 — pin stays 0.19.1 per plan,
  bump as own batch). MSRV 1.94, edition 2024.
- socketioxide-redis **0.5.0**: depends socketioxide-core 0.21 (matches
  socketioxide 0.19.1's core 0.21.0) + redis 1.x. Compile-checked against
  socketioxide =0.19.1 + redis =1.8.5 + axum 0.8.9: **compiles**.
- Client proof: official socket.io-client **4.8.4** (Node 24), websocket-only.

## Proven (9/9 client checks, real wire protocol)
Bad ticket -> connect_error `invalid_ticket`; /tenant connect +
`tenant.ready`; room broadcast `tenant.invalidate` + ack; /inbox connect +
`inbox.ready`; `conversation:join` ack; typing -> `inbox.typing` fanout;
`message:send` ack + room emit; `presence:heartbeat`/`read`/`resume` acks;
reconnect fresh socket. cargo fmt/clippy -D warnings/test (2) green.

## Node contract mirrored
Path `/api/socket.io` both namespaces, websocket-only, ping 25s/timeout 20s,
max payload 64KiB, ticket in handshake auth, room `${tenantId}:${conversationId}`,
event names from inventory/websocket.csv.

## Gaps / not proven
1. **Redis adapter protocol incompatible with JS @socketio/redis-adapter**
   (crate docs explicit): Node and Rust replicas cannot share rooms during
   coexistence. Gateway cutover must be atomic (all replicas Rust at once)
   or rooms partitioned by runtime until cutover.
2. **connectionStateRecovery**: Node enables 2min recovery; socketioxide
   0.19.1 has no recovery support found in source. `recovered` will be
   false; inbox `resume` + DB replay must cover missed events (already
   the design), tenant invalidations need refetch-on-reconnect (client
   already re-mints ticket per reconnect).
3. Per-namespace max payload (tenant 16KiB vs inbox 64KiB): one server =
   one cap (64KiB); enforce 16KiB in tenant handlers if parity required.
4. Real ticket verification, same-host origin check, 15min max session
   force-disconnect, presence in Redis, backpressure/slow-consumer,
   load numbers: not in spike, Batch 3 proper.
5. BroadcastOperators::emit is async — dropping the future silently
   no-ops (bit the spike twice). Lint/review rule: always await.

## Recommendation: GO
socketioxide 0.19.1 on Axum+Tokio. Wire parity proven with the official
client; gaps are manageable and named. Fallback (fastwebsockets + hand
codec) not needed unless load numbers fail in Batch 3.
