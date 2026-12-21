//! Accounting + payroll + attendance-clock pure logic (Batch 4 lane A).
//!
//! Node evidence (main `69d487c`):
//! - `accounting/accounting.controller.ts`: entries CRUD + reports
//!   (trial-balance/P&L/balance-sheet/ledger), AccountingEnabledGuard
//!   + RequiresFeature('admin_accounting'), permissions
//!     view_accounting / post_journal_accounting.
//! - `accounting-drizzle.repository.ts` createEntry: line-shape
//!   checks, per-leg roundMoney, exact totalDebit == totalCredit,
//!   period exists/open, accounts exist, group accounts rejected,
//!   entry date within period, JE-YYMMDD-NNNN counter mint.
//! - `payroll/payroll.service.ts`: STATUS_TRANSITIONS
//!   reviewed<-[draft], approved<-[reviewed],
//!   cancelled<-[draft,reviewed]; approved locked; salary expense
//!   excludes Commission earnings; periodKey YYYY-MM.
//! - Attendance clock states mirror admin header widget semantics
//!   (not-in/working/break/day-done); hr-attendance routes remain.

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::AccountingError;
pub use model::{
    AccountType, BalancedJournal, ClockAction, ClockState, JournalLine, PayslipItem, PayslipStatus,
    ReportRow,
};
pub use rules::{
    balance_sheet_totals, check_entry_date, check_period_open, check_postable, clamp_pagination,
    clock_transition, outstanding, payslip_transition, period_key, profit_and_loss_totals,
    round_money, salary_expense_amount, trial_balance_totals, validate_journal, worked_minutes,
};
