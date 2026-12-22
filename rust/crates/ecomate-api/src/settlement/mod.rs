//! Commissions + courier settlement + customer credit routes.
//! Coverage: rust/SETTLEMENT-COVERAGE.md. Guards (Roles/Feature)
//! enforced by guard lane; table records Node surface.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{get, patch, post},
};
pub use handlers::SettlementState;
use handlers::{
    create_legacy_rule, customer_credit, delete_legacy_rule, get_rule_v2, list_earnings,
    list_legacy_rules, list_rules_v2, not_yet, preview_rule, purposes, set_legacy_active,
    update_legacy_rule,
};

/// Node-identical route table (34 courier-settlement +
/// 20 commissions + 2 customer-credit = 56).
pub fn routes(state: SettlementState) -> Router {
    Router::new()
        // Commissions (20)
        .route("/api/hr/commissions/v2/purposes", get(purposes))
        .route(
            "/api/hr/commissions/v2/rules",
            get(list_rules_v2).post(not_yet),
        )
        .route(
            "/api/hr/commissions/v2/rules/{id}",
            get(get_rule_v2).patch(not_yet),
        )
        .route("/api/hr/commissions/v2/rules/preview", post(preview_rule))
        .route("/api/hr/commissions/v2/rules/{id}/active", post(not_yet))
        .route("/api/hr/commissions/v2/rules/{id}/end", post(not_yet))
        .route("/api/hr/commissions/v2/report", get(not_yet))
        .route("/api/hr/commissions/v2/report/by-rule", get(not_yet))
        .route("/api/hr/commissions/v2/report/trend", get(not_yet))
        .route("/api/hr/commissions/v2/report/drilldown", get(not_yet))
        .route("/api/hr/commissions/v2/earnings/{id}", get(not_yet))
        .route(
            "/api/hr/commissions/rules",
            post(create_legacy_rule).get(list_legacy_rules),
        )
        .route(
            "/api/hr/commissions/rules/{id}",
            patch(update_legacy_rule).delete(delete_legacy_rule),
        )
        .route(
            "/api/hr/commissions/rules/{id}/active",
            post(set_legacy_active),
        )
        .route("/api/hr/commissions/earnings", get(list_earnings))
        .route("/api/hr/commissions/earnings/{id}/reverse", post(not_yet))
        // Courier settlement (34)
        .route("/api/courier-settlement/overview", get(not_yet))
        .route("/api/courier-settlement/invoices", get(not_yet))
        .route("/api/courier-settlement/balances", get(not_yet))
        .route("/api/courier-settlement/exceptions", get(not_yet))
        .route(
            "/api/courier-settlement/exceptions/{id}/acknowledge",
            post(not_yet),
        )
        .route("/api/courier-settlement/invoices/upload", post(not_yet))
        .route("/api/courier-settlement/invoices/{id}", get(not_yet))
        .route("/api/courier-settlement/invoices/{id}/source", get(not_yet))
        .route(
            "/api/courier-settlement/invoices/{id}/historical",
            get(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/effective",
            get(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/activity",
            get(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/adjustments",
            get(not_yet).post(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/adjustments/preview",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/preview",
            get(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/import",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/finalize",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/discard",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/reclaim-stale",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/repair-accounting",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/post-accounting",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/adjustments/{id}/reverse",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/mappings",
            get(not_yet).post(not_yet),
        )
        .route(
            "/api/courier-settlement/mappings/{id}/activate",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/mappings/{id}/deactivate",
            post(not_yet),
        )
        .route("/api/courier-settlement/reconciliation", get(not_yet))
        .route("/api/courier-settlement/rows/{rowId}", get(not_yet))
        .route("/api/courier-settlement/rows/{rowId}/match", post(not_yet))
        .route(
            "/api/courier-settlement/rows/{rowId}/revalidate",
            post(not_yet),
        )
        .route(
            "/api/courier-settlement/finance-rules",
            get(not_yet).post(not_yet),
        )
        .route("/api/courier-settlement/finance-rules/test", post(not_yet))
        .route(
            "/api/courier-settlement/orders/{orderId}/cost-projection",
            get(not_yet),
        )
        // Customer credit (2)
        .route("/api/customers/{id}/credit", get(customer_credit))
        .route("/api/orders/{id}/apply-credit", post(not_yet))
        .with_state(state)
}
