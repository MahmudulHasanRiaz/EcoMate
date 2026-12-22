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
//!   PATCH /api/payroll/payslips/:id/status (reviewed/approved/
//!       cancelled + compensation-expense post/reverse, wave14)
//!   POST /api/payroll/payslips/generate, PATCH .../:id/approve
//!       (draft->paid + expense), POST .../:id/payments,
//!       POST .../:id/payments/:paymentId/void (wave14; journal
//!       leg honest 501 when an account/journalEntryId is in
//!       play — PaymentJournalService absent from evidence)
//! Wave 24: POST payments/backfill-journals (scan + per-kind
//! posters, dry-run guards) and POST payroll/salary-structure
//! ported (repo_wave24*). No unconditional 501 mounts remain
//! in this module.

mod dto;
mod handlers;
mod handlers_more;
mod handlers_payroll_money;
mod handlers_wave24;
mod repo;
mod repo_more;
mod repo_payroll;
mod repo_payroll_money;
mod repo_wave24;
mod repo_wave24_journal;
mod repo_wave24_salary;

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
            post(handlers_wave24::backfill_journals),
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
            get(handlers_more::list_accounts).post(handlers_more::create_account),
        )
        .route("/api/accounts/tree", get(handlers_more::account_tree))
        .route(
            "/api/accounts/{id}",
            get(handlers_more::get_account)
                .put(handlers_more::update_account)
                .delete(handlers_more::delete_account),
        )
        .route(
            "/api/financial-periods",
            get(handlers_more::list_periods).post(handlers_more::create_period),
        )
        .route(
            "/api/financial-periods/{id}",
            get(handlers_more::get_period),
        )
        .route(
            "/api/financial-periods/{id}/close",
            patch(handlers_more::close_period),
        )
        .route(
            "/api/financial-periods/{id}/open",
            patch(handlers_more::open_period),
        )
        .route(
            "/api/opening-balances",
            post(handlers_more::set_opening_balance),
        )
        .route(
            "/api/opening-balances/{period_id}",
            get(handlers_more::get_opening_balances),
        )
        .route(
            "/api/payroll/salary-structure",
            post(handlers_wave24::set_salary_structure_handler),
        )
        .route(
            "/api/payroll/salary-structure/history/{employee_id}",
            get(handlers_more::salary_structure_history),
        )
        .route(
            "/api/payroll/salary-structure/{employee_id}",
            get(handlers_more::get_salary_structure),
        )
        .route(
            "/api/payroll/summary/{employee_id}",
            get(handlers_more::payroll_summary),
        )
        .route(
            "/api/payroll/payslips/generate",
            post(handlers_payroll_money::generate_payslip),
        )
        .route("/api/payroll/payslips", get(handlers::list_payslips))
        .route("/api/payroll/payslips/{id}", get(handlers::get_payslip))
        .route(
            "/api/payroll/payslips/{id}/approve",
            patch(handlers_payroll_money::approve_payslip),
        )
        .route(
            "/api/payroll/payslips/{id}/status",
            patch(handlers_payroll_money::set_payslip_status),
        )
        .route(
            "/api/payroll/payslips/{id}/payments",
            get(handlers_more::payslip_payments).post(handlers_payroll_money::create_payment),
        )
        .route(
            "/api/payroll/payslips/{id}/payments/{payment_id}/void",
            post(handlers_payroll_money::void_payment),
        )
        .with_state(state)
}
