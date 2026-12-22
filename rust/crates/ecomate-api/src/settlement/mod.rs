//! Commissions + courier settlement + customer credit routes.
//! Coverage: rust/SETTLEMENT-COVERAGE.md. Guards (Roles/Feature)
//! enforced by guard lane; table records Node surface.

mod courier_logic;
mod courier_parse;
mod courier_xlsx;
mod dto;
mod handlers;
mod handlers_courier_import;
mod handlers_courier_write;
mod handlers_money;
mod repo;
mod repo_courier;
mod repo_courier_adjust;
mod repo_courier_analyze;
mod repo_courier_commit;
mod repo_courier_detail;
mod repo_courier_finance;
mod repo_courier_import;
mod repo_courier_journal;
mod repo_courier_money;
mod repo_courier_preview;
mod repo_courier_source;
mod repo_courier_write;
mod repo_credit;
mod repo_money;
mod repo_reports;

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
use handlers_courier_import::{import_invoice, preview_draft, source_file, upload};
use handlers_courier_write::{
    ack_exception, adjustment_preview, apply_credit, approve_finance_rule, cost_projection,
    create_adjustment, discard, finalize, reclaim_stale, reconciliation, repair_accounting,
    reverse_adjustment, row_detail, row_match, row_revalidate, test_finance_rule_handler,
};
use handlers_money::{
    activate_mapping, courier_activity, courier_adjustments, courier_balances, courier_effective,
    courier_exceptions, courier_finance_rules, courier_historical, courier_invoice_detail,
    courier_invoices, courier_mappings, courier_overview, create_mapping, create_rule_v2,
    deactivate_mapping, earning_detail, end_rule_v2, report, report_by_rule, report_drilldown,
    report_trend, reverse_earning, set_rule_v2_active, update_rule_v2,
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
        .route("/api/hr/commissions/v2/report", get(report))
        .route("/api/hr/commissions/v2/report/by-rule", get(report_by_rule))
        .route("/api/hr/commissions/v2/report/trend", get(report_trend))
        .route(
            "/api/hr/commissions/v2/report/drilldown",
            get(report_drilldown),
        )
        .route("/api/hr/commissions/v2/earnings/{id}", get(earning_detail))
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
            post(reverse_earning),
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
            post(ack_exception),
        )
        .route(
            "/api/courier-settlement/invoices/upload",
            post(upload).layer(axum::extract::DefaultBodyLimit::max(26 * 1024 * 1024)),
        )
        .route(
            "/api/courier-settlement/invoices/{id}",
            get(courier_invoice_detail),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/source",
            get(source_file),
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
            get(courier_adjustments).post(create_adjustment),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/adjustments/preview",
            post(adjustment_preview),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/preview",
            get(preview_draft),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/import",
            post(import_invoice),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/finalize",
            post(finalize),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/discard",
            post(discard),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/reclaim-stale",
            post(reclaim_stale),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/repair-accounting",
            post(repair_accounting),
        )
        .route(
            "/api/courier-settlement/invoices/{id}/post-accounting",
            post(repair_accounting),
        )
        .route(
            "/api/courier-settlement/adjustments/{id}/reverse",
            post(reverse_adjustment),
        )
        .route(
            "/api/courier-settlement/mappings",
            get(courier_mappings).post(create_mapping),
        )
        .route(
            "/api/courier-settlement/mappings/{id}/activate",
            post(activate_mapping),
        )
        .route(
            "/api/courier-settlement/mappings/{id}/deactivate",
            post(deactivate_mapping),
        )
        .route(
            "/api/courier-settlement/reconciliation",
            get(reconciliation),
        )
        .route("/api/courier-settlement/rows/{rowId}", get(row_detail))
        .route(
            "/api/courier-settlement/rows/{rowId}/match",
            post(row_match),
        )
        .route(
            "/api/courier-settlement/rows/{rowId}/revalidate",
            post(row_revalidate),
        )
        .route(
            "/api/courier-settlement/finance-rules",
            get(courier_finance_rules).post(approve_finance_rule),
        )
        .route(
            "/api/courier-settlement/finance-rules/test",
            post(test_finance_rule_handler),
        )
        .route(
            "/api/courier-settlement/orders/{orderId}/cost-projection",
            get(cost_projection),
        )
        // Customer credit (2)
        .route("/api/customers/{id}/credit", get(customer_credit))
        .route("/api/orders/{id}/apply-credit", post(apply_credit))
        .with_state(state)
}
