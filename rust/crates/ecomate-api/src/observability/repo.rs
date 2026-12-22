//! No SQL: pool gauge reads DbPool::stats() in-process (Node
//! MetricsService poolClients collect -> database.poolStats()).
//! Queue gauges need BullMQ handles (22 OBSERVED_QUEUES in Node
//! observability/queues.ts) — no Rust queue registry exists yet.
