//! Analytics + dashboard HTTP module (Batch 4 lane C).
//! Router = route table. Coverage: rust/ANALYTICS-COVERAGE.md.
//!
//! PORTED (handler + repo SQL + domain rules):
//!   GET /api/analytics/sales-kpi            (Roles + admin_analytics)
//!   GET /api/analytics/revenue-trend        (Roles + admin_analytics)
//!   GET /api/analytics/marketing-kpi        (Roles + admin_analytics)
//!   GET /api/analytics/traffic-sources      (Roles + admin_analytics)
//!   GET /api/dashboard/stats                (Roles + admin_orders)
//!   GET /api/dashboard/analytics            (Roles + admin_orders)
//!   GET /api/dashboard/pending-orders       (Roles + admin_orders)
//!   GET /api/dashboard/low-stock            (Roles + admin_orders)
//!   GET /api/dashboard/top-products         (Roles + admin_orders)
//!   GET /api/dashboard/order-status-distribution
//!   GET /api/dashboard/revenue-by-payment
//!   GET /api/dashboard/new-customers
//!   GET /api/dashboard/pending-refunds
//!   GET /api/dashboard/pending-payments
//!   GET /api/dashboard/today-kpi
//!   GET /api/dashboard/operational-kpis
//!   GET /api/dashboard/operational-pipeline-kpis
//!   GET /api/dashboard/activity-log
//!
//! REGISTERED 501 (honest, not parity):
//!   GET /api/dashboard/pending-dispatch — Node returns full Order
//!     rows incl. capability secrets; safe projection undecided.
//!
//! NOT REGISTERED (see ANALYTICS-COVERAGE.md): business-analytics
//! 29 routes, marketing 96 routes — foundations (range/envelope/
//! cache/KPI) ported in domain, endpoints next rounds.

mod dto;
mod handlers;
mod repo;
mod repo_ops;

use axum::Router;
use axum::routing::get;

pub use dto::RangeQuery;
pub use handlers::AnalyticsState;

/// Analytics + dashboard router; mount under tenant middleware +
/// guard layer (Roles/RequiresFeature enforced there).
pub fn router(state: AnalyticsState) -> Router {
    Router::new()
        .route("/api/analytics/sales-kpi", get(handlers::sales_kpi))
        .route("/api/analytics/revenue-trend", get(handlers::revenue_trend))
        .route("/api/analytics/by-website", get(handlers::by_website))
        .route("/api/analytics/marketing-kpi", get(handlers::marketing_kpi))
        .route(
            "/api/analytics/traffic-sources",
            get(handlers::traffic_sources),
        )
        .route("/api/dashboard/stats", get(handlers::dashboard_stats))
        .route(
            "/api/dashboard/analytics",
            get(handlers::dashboard_analytics),
        )
        .route(
            "/api/dashboard/pending-orders",
            get(handlers::pending_orders),
        )
        .route("/api/dashboard/low-stock", get(handlers::low_stock))
        .route("/api/dashboard/top-products", get(handlers::top_products))
        .route(
            "/api/dashboard/order-status-distribution",
            get(handlers::order_status_distribution),
        )
        .route(
            "/api/dashboard/revenue-by-payment",
            get(handlers::revenue_by_payment),
        )
        .route("/api/dashboard/new-customers", get(handlers::new_customers))
        .route(
            "/api/dashboard/pending-refunds",
            get(handlers::pending_refunds),
        )
        .route(
            "/api/dashboard/pending-dispatch",
            get(handlers::pending_dispatch),
        )
        .route(
            "/api/dashboard/pending-payments",
            get(handlers::pending_payments),
        )
        .route("/api/dashboard/today-kpi", get(handlers::today_kpi))
        .route(
            "/api/dashboard/operational-kpis",
            get(handlers::operational_kpis),
        )
        .route(
            "/api/dashboard/operational-pipeline-kpis",
            get(handlers::operational_pipeline_kpis),
        )
        .route("/api/dashboard/activity-log", get(handlers::activity_log))
        .with_state(state)
}
