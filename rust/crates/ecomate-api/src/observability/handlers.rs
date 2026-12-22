//! Prometheus scrape (Node observability/metrics.service.ts).
//! ecomate-core observability is tracing/request-id only — there
//! is no prom-client-equivalent registry in the Rust tree, and no
//! HTTP interceptor / BullMQ queue handle / alert counter is
//! reachable from this module. What is real here: the exact
//! HELP/TYPE declarations for all five Node metrics plus live
//! database_pool_clients samples from DbPool::stats() (total /
//! idle / max; sqlx exposes no waiting count, so that one Node
//! sample is absent). Unobserved prom-client metrics emit exactly
//! HELP/TYPE with no samples, so the http/queue/alert blocks match
//! a freshly-booted Node process; they will NOT move until the
//! registry/interceptor lane lands. Node collectDefaultMetrics
//! process_* series are likewise absent (named gap, not faked).
use axum::extract::State;
use axum::http::header::CONTENT_TYPE;
use axum::response::IntoResponse;
use ecomate_db::DbPool;
use std::sync::Arc;

#[derive(Clone)]
pub struct ObservabilityState {
    pub db: Arc<DbPool>,
}

pub async fn scrape(State(s): State<ObservabilityState>) -> impl IntoResponse {
    let stats = s.db.stats();
    let body = format!(
        "# HELP http_request_duration_seconds HTTP request duration in seconds\n\
         # TYPE http_request_duration_seconds histogram\n\
         # HELP http_requests_total Total HTTP requests\n\
         # TYPE http_requests_total counter\n\
         # HELP bullmq_queue_jobs BullMQ job counts by queue and state (scrape-time read)\n\
         # TYPE bullmq_queue_jobs gauge\n\
         # HELP database_pool_clients Shared pg pool clients by state (pool saturation signal)\n\
         # TYPE database_pool_clients gauge\n\
         database_pool_clients{{state=\"total\"}} {}\n\
         database_pool_clients{{state=\"idle\"}} {}\n\
         database_pool_clients{{state=\"max\"}} {}\n\
         # HELP ops_alerts_total Ops email alerts attempted, by kind and result\n\
         # TYPE ops_alerts_total counter\n",
        stats.total, stats.idle, stats.max
    );
    (
        [(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
        body,
    )
}
