//! Commissions + courier settlement + customer credit routes.
//! Coverage: rust/SETTLEMENT-COVERAGE.md. Guards (Roles/Feature)
//! enforced by guard lane; table records Node surface.

mod dto;
mod handlers;
mod handlers_money;
mod repo;
mod repo_courier;
mod repo_courier_detail;
mod repo_money;

use axum::{
    Router,
    routing::{get, patch, post},
};
pub use handlers::SettlementState;
use handlers::{
    create_legacy_rule, customer_credit, delete_legacy_rule, get_rule_v2, list_earnings,
    list_legacy_rules, list_rules_v2, preview_rule, purposes, set_legacy_active,
    update_legacy_rule,
};
use handlers_money::{
    courier_activity, courier_adjustments, courier_balances, courier_effective, courier_exceptions,
    courier_finance_rules, courier_historical, courier_invoice_detail, courier_invoices,
    courier_mappings, courier_overview, create_rule_v2, end_rule_v2, np_ack_exception,
    np_activate_mapping, np_adjustment_preview, np_apply_credit, np_approve_finance_rule,
    np_cost_projection, np_create_adjustment, np_create_mapping, np_deactivate_mapping, np_discard,
    np_earning_detail, np_finalize, np_import, np_post_accounting, np_preview_draft, np_reclaim,
    np_reconciliation, np_repair, np_report, np_report_by_rule, np_report_drilldown,
    np_report_trend, np_reverse_adjustment, np_reverse_earning, np_row_detail, np_row_match,
    np_row_revalidate, np_source, np_test_finance_rule, np_upload, set_rule_v2_active,
    update_rule_v2,
};

/// Node-identical route table (34 courier-settlement +
/// 20 commissions + 2 customer-credit = 56).
pub fn routes(state: SettlementState) -> Router {
    Router::new()
        // Commissions (20)
        .route("/api/hr/commissions/v2/purposes", get(purposes))
        .route(
            "/api/hr/commissions/v2/rules",
            get(list_rules_v2).post(create_rule_v2),
        )
        .route(
            "/api/hr/commissions/v2/rules/{id}",
            get(get_rule_v2).patch(update_rule_v2),
        )
        .route("/api/hr/commissions/v2/rules/preview", post(preview_rule))
        .route(
            "/api/hr/commissions/v2/rules/{id}/active",
            post(set_rule_v2_active),
        )
        .route("/api/hr/commissions/v2/rules/{id}/end", post(end_rule_v2))
        .route("/api/hr/commissions/v2/report", get(np_report))
        .route(
            "/api/hr/commissions/v2/report/by-rule",
            get(np_report_by_rule),
        )
        .route("/api/hr/commissions/v2/report/trend", get(np_report_trend))
        .route(
            "/api/hr/commissions/v2/report/drilldown",
            get(np_report_drilldown),
        )
        .route(
            "/api/hr/commissions/v2/earnings/{id}",
            get(np_earning_detail),
        )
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
        .route(
            "/api/hr/commissions/earnings/{id}/reverse",
            post(np_reverse_earning),
        )
        // Courier settlement (34)
        .route("/api/courier-settlement/overview", get(courier_overview))
        .route("/api/courier-settlement/invoices", get(courier_invoices))
        .route("/api/courier-settlement/balances", get(courier_balances))
        .route(
            "/api/courier-settlement/exceptions",
            get(courier_exceptions),
        )
        .route(
            "/api/courier-settlement/exceptions/{id}/acknowledge",
            post(np_ack_exception),
        )
        .route("/api/courier-settlement/invoices/upload", post(np_upload))
        .route(
            "/api/courier-settlement/invoices/{id}",
            get(courier_invoice_detail),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/source",
            get(np_source),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/historical",
            get(courier_historical),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/effective",
            get(courier_effective),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/activity",
            get(courier_activity),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/adjustments",
            get(courier_adjustments).post(np_create_adjustment),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/adjustments/preview",
            post(np_adjustment_preview),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/preview",
            get(np_preview_draft),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/import",
            post(np_import),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/finalize",
            post(np_finalize),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/discard",
            post(np_discard),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/reclaim-stale",
            post(np_reclaim),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/repair-accounting",
            post(np_repair),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/post-accounting",
            post(np_post_accounting),
        )
        .route(
            "/api/courier-settlement/adjustments/{id}/reverse",
            post(np_reverse_adjustment),
        )
        .route(
            "/api/courier-settlement/mappings",
            get(courier_mappings).post(np_create_mapping),
        )
        .route(
            "/api/courier-settlement/mappings/{id}/activate",
            post(np_activate_mapping),
        )
        .route(
            "/api/courier-settlement/mappings/{id}/deactivate",
            post(np_deactivate_mapping),
        )
        .route(
            "/api/courier-settlement/reconciliation",
            get(np_reconciliation),
        )
        .route("/api/courier-settlement/rows/{rowId}", get(np_row_detail))
        .route(
            "/api/courier-settlement/rows/{rowId}/match",
            post(np_row_match),
        )
        .route(
            "/api/courier-settlement/rows/{rowId}/revalidate",
            post(np_row_revalidate),
        )
        .route(
            "/api/courier-settlement/finance-rules",
            get(courier_finance_rules).post(np_approve_finance_rule),
        )
        .route(
            "/api/courier-settlement/finance-rules/test",
            post(np_test_finance_rule),
        )
        .route(
            "/api/courier-settlement/orders/{orderId}/cost-projection",
            get(np_cost_projection),
        )
        // Customer credit (2)
        .route("/api/customers/{id}/credit", get(customer_credit))
        .route("/api/orders/{id}/apply-credit", post(np_apply_credit))
        .with_state(state)
}
