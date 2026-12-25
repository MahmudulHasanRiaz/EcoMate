# VM load/golden/isolation — 2026-12-25 19:05 Dhaka
- Sequential health/products/categories 200, 1.41-1.92s (VM proxy dominated).
- Concurrent 10: 40 req, 30x200, p50 1.452s p95 1.833s. Concurrent 25: 100 req, 64x200, p50 1.735s p95 2.392s. Non-200 likely proxy/rate-limit; NOT gate-grade, do not judge p95/RAM.
- Header spoof curl recheck: 200, same latency class; prior lane host-data-only PASS stands.
- Golden full vs Node + Node baseline + real-DB isolation: still require Mac k6 + rollback window + two-tenant cookies/DB access. Parity tick 0, gate UNJUDGED.
