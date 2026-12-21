//! Accounting + payroll HTTP module (Batch 4 lane A). Router =
//! route table. Guards: AccountingEnabledGuard +
//! RequiresFeature('admin_accounting'/'admin_payroll') +
//! permissions (guard lane enforces; recorded here).
//!
//! PORTED (handler + repo SQL + domain rules):
//!   GET/POST /api/accounting/entries, GET/DELETE /entries/:id
//!   GET /api/accounting/reports/{trial-balance,profit-and-loss,
//!       balance-sheet,ledger/:accountId}
//!   GET /api/accounts, GET /api/financial-periods
//!   GET /api/payroll/payslips, GET /api/payroll/payslips/:id
//!   PATCH /api/payroll/payslips/:id/status (lifecycle gate exact;
//!       money legs honest 501)
//! REGISTERED 501 (remaining, see ACCOUNTING-COVERAGE.md):
//!   POST /api/accounting/payments/backfill-journals
//!   accounts POST/PUT/DELETE/:id/tree; periods POST/GET/:id/
//!   close/open; opening-balances POST/GET; payroll salary-
//!   structure POST/GET/history, summary, generate, approve,
//!   payslip payments GET/POST/void

mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, patch, post};

pub use dto::ActorContext;
pub use handlers::AccountingState;

/// Accounting + payroll router; mount under tenant middleware.
pub fn router(state: AccountingState) -> Router {
    Router::new()
        .route(
            "/api/accounting/entries",
            get(handlers::list_entries).post(handlers::create_entry),
        )
        .route(
            "/api/accounting/entries/{id}",
            get(handlers::get_entry).delete(handlers::delete_entry),
        )
        .route(
            "/api/accounting/payments/backfill-journals",
            post(handlers::not_ported),
        )
        .route(
            "/api/accounting/reports/trial-balance",
            get(handlers::trial_balance),
        )
        .route(
            "/api/accounting/reports/profit-and-loss",
            get(handlers::profit_and_loss),
        )
        .route(
            "/api/accounting/reports/balance-sheet",
            get(handlers::balance_sheet),
        )
        .route(
            "/api/accounting/reports/ledger/{account_id}",
            get(handlers::account_ledger),
        )
        .route(
            "/api/accounts",
            get(handlers::list_accounts).post(handlers::not_ported),
        )
        .route("/api/accounts/tree", get(handlers::not_ported))
        .route(
            "/api/accounts/{id}",
            get(handlers::not_ported)
                .put(handlers::not_ported)
                .delete(handlers::not_ported),
        )
        .route(
            "/api/financial-periods",
            get(handlers::list_periods).post(handlers::not_ported),
        )
        .route("/api/financial-periods/{id}", get(handlers::not_ported))
        .route(
            "/api/financial-periods/{id}/close",
            patch(handlers::not_ported),
        )
        .route(
            "/api/financial-periods/{id}/open",
            patch(handlers::not_ported),
        )
        .route("/api/opening-balances", post(handlers::not_ported))
        .route(
            "/api/opening-balances/{period_id}",
            get(handlers::not_ported),
        )
        .route("/api/payroll/salary-structure", post(handlers::not_ported))
        .route(
            "/api/payroll/salary-structure/history/{employee_id}",
            get(handlers::not_ported),
        )
        .route(
            "/api/payroll/salary-structure/{employee_id}",
            get(handlers::not_ported),
        )
        .route(
            "/api/payroll/summary/{employee_id}",
            get(handlers::not_ported),
        )
        .route("/api/payroll/payslips/generate", post(handlers::not_ported))
        .route("/api/payroll/payslips", get(handlers::list_payslips))
        .route("/api/payroll/payslips/{id}", get(handlers::get_payslip))
        .route(
            "/api/payroll/payslips/{id}/approve",
            patch(handlers::not_ported),
        )
        .route(
            "/api/payroll/payslips/{id}/status",
            patch(handlers::set_payslip_status),
        )
        .route(
            "/api/payroll/payslips/{id}/payments",
            get(handlers::not_ported).post(handlers::not_ported),
        )
        .route(
            "/api/payroll/payslips/{id}/payments/{payment_id}/void",
            post(handlers::not_ported),
        )
        .with_state(state)
}
