//! Node `business-analytics` module (wave 15 lane B).
//! Guards: Roles superadmin/admin/employee + RequiresFeature
//! admin_analytics + view_analytics (financial routes also
//! view_financial_summary) — enforced in the guard layer.
//!
//! PORTED: 29/29 routes (inventory/value unscoped delegates to
//! the absent FIFO valuation and stays honest 501 naming the leg).
//! Rollup backfill/coverage: rollup.rs (derive + whole-day
//! replace + coverage, platform-token gated).
//! Coverage: rust/ANALYTICS-COVERAGE.md wave-15 section.

mod cohort;
mod cohort_filter;
mod context;
mod dto;
mod handlers;
mod handlers_customers;
mod handlers_expenses;
mod handlers_fulfillment;
mod handlers_inventory;
mod handlers_inventory2;
mod handlers_marketing;
mod handlers_marketing_campaigns;
mod handlers_marketing_summary;
mod handlers_overview;
mod handlers_pnl;
mod handlers_products;
mod handlers_reconciliation;
mod handlers_sales;
mod inventory_fetch;
mod metric;
mod pnl;
mod pnl_envelop;
mod products_compute;
mod products_envelop;
mod recon_checks;
mod recon_fetch;
mod repo;
mod repo_expenses;
mod repo_settlement;
mod return_impact;
mod rollup;
mod sales_compute;

use axum::{
    Router,
    routing::{get, post},
};
pub use handlers::BusinessAnalyticsState;

/// Node-identical route table for `business-analytics` (29 routes).
pub fn routes(state: BusinessAnalyticsState) -> Router {
    Router::new()
        .route(
            "/api/business-analytics/customers",
            get(handlers_customers::customers_list),
        )
        .route(
            "/api/business-analytics/customers/cohorts",
            get(handlers_customers::customers_cohorts),
        )
        .route(
            "/api/business-analytics/customers/summary",
            get(handlers_customers::customers_summary),
        )
        .route(
            "/api/business-analytics/expenses",
            get(handlers_expenses::expenses_root),
        )
        .route(
            "/api/business-analytics/expenses/categories",
            get(handlers_expenses::expenses_categories),
        )
        .route(
            "/api/business-analytics/expenses/list",
            get(handlers_expenses::expenses_list),
        )
        .route(
            "/api/business-analytics/expenses/summary",
            get(handlers_pnl::expenses_summary),
        )
        .route(
            "/api/business-analytics/expenses/trend",
            get(handlers_expenses::expenses_trend),
        )
        .route(
            "/api/business-analytics/fulfillment",
            get(handlers_fulfillment::fulfillment),
        )
        .route(
            "/api/business-analytics/inventory/ledger",
            get(handlers_inventory::inventory_ledger),
        )
        .route(
            "/api/business-analytics/inventory/movement",
            get(handlers_inventory2::inventory_movement),
        )
        .route(
            "/api/business-analytics/inventory/stockouts",
            get(handlers_inventory2::inventory_stockouts),
        )
        .route(
            "/api/business-analytics/inventory/value",
            get(handlers_inventory2::inventory_value),
        )
        .route("/api/business-analytics/lenses", get(handlers_pnl::lenses))
        .route(
            "/api/business-analytics/marketing/campaigns",
            get(handlers_marketing_campaigns::marketing_campaigns),
        )
        .route(
            "/api/business-analytics/marketing/summary",
            get(handlers_marketing_summary::marketing_summary),
        )
        .route(
            "/api/business-analytics/marketing/undated",
            get(handlers_marketing::marketing_undated),
        )
        .route(
            "/api/business-analytics/overview",
            get(handlers_overview::overview),
        )
        .route("/api/business-analytics/pnl", get(handlers_pnl::pnl))
        .route(
            "/api/business-analytics/products",
            get(handlers_products::products_list),
        )
        .route(
            "/api/business-analytics/products/{p1}",
            get(handlers_products::product_detail),
        )
        .route(
            "/api/business-analytics/products/uncosted",
            get(handlers_products::products_uncosted),
        )
        .route(
            "/api/business-analytics/reconciliation",
            get(handlers_reconciliation::reconciliation),
        )
        .route(
            "/api/business-analytics/sales/funnel",
            get(handlers_sales::sales_funnel),
        )
        .route(
            "/api/business-analytics/sales/pipeline",
            get(handlers_sales::sales_pipeline),
        )
        .route(
            "/api/business-analytics/sales/settlement",
            get(handlers_sales::sales_settlement),
        )
        .route(
            "/api/business-analytics/sales/summary",
            get(handlers_sales::sales_summary),
        )
        .route(
            "/api/internal/analytics-rollups/backfill",
            post(rollup::rollup_backfill),
        )
        .route(
            "/api/internal/analytics-rollups/coverage",
            get(rollup::rollup_coverage),
        )
        .with_state(state)
}
