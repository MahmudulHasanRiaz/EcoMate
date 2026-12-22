# Performance defaults (wave 16, PLAN §17)
Implemented in ecomate-core::perf, wired tenant(512)/saas(256)/auth(256):
- Per-request deadline 15s, upload/import/export 120s -> 408 Node shape.
  Health + realtime WS excluded (long-lived contract).
- Body limits: global 1MiB (Fastify Node default), auth/login 64KiB,
  upload 16MiB (Node media cap 15MB), import/export 2MiB -> 413 Node
  shape; Content-Length fast path + DefaultBodyLimit extension.
- Bounded concurrency, load-shed 503 + Retry-After: 1, Node shape.
- Graceful shutdown drain ceiling 15s all 4 bins (worker queue drain
  keeps DrainPolicy 25s); stuck connection cannot hang deploy.
- Env overrides PERF_REQUEST_TIMEOUT_MS/PERF_MAX_CONCURRENCY/
  PERF_BODY_LIMIT_BYTES, fail-closed garbage/zero.
- Release profile: opt-level 3, thin LTO, codegen-units 16, strip
  symbols. Fat LTO/cgu=1 NOT adopted: ~3x build cost, gain unmeasured
  (PLAN §1) — A/B on staging load test before switching.
- Allocator: glibc default kept. mimalloc/jemalloc A/B owed with
  staging numbers (RSS + p95), not fashion. No numbers claimed yet:
  local VM 1.5 CPU shared, release load test belongs on staging host
  vs Node baseline (gate p95 >=30% better, RAM >=40% lower).
Gaps: readiness-fails-first on SIGTERM (needs shared flag wiring),
tokio-console, per-route limits beyond path classes.
