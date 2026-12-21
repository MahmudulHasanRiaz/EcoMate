//! Accounting/payroll/attendance types. Money is exact Decimal
//! (taka, 2dp); never f64. Node float divergences are reported,
//! never replicated (PLAN §0.7).

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

/// Chart-of-accounts account type (Node `Account.type` enum text).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountType {
    /// Assets (debit-normal).
    Asset,
    /// Liabilities (credit-normal).
    Liability,
    /// Equity (credit-normal).
    Equity,
    /// Income (credit-normal).
    Income,
    /// Expenses (debit-normal).
    Expense,
}

impl AccountType {
    /// Parse Node enum text; unknown = None (never guess).
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "asset" => Some(Self::Asset),
            "liability" => Some(Self::Liability),
            "equity" => Some(Self::Equity),
            "income" => Some(Self::Income),
            "expense" => Some(Self::Expense),
            _ => None,
        }
    }
    /// Node enum text.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Asset => "asset",
            Self::Liability => "liability",
            Self::Equity => "equity",
            Self::Income => "income",
            Self::Expense => "expense",
        }
    }
    /// True when the account's normal balance is debit.
    pub fn debit_normal(self) -> bool {
        matches!(self, Self::Asset | Self::Expense)
    }
    /// Balance-sheet accounts (asset/liability/equity).
    pub fn is_balance_sheet(self) -> bool {
        matches!(self, Self::Asset | Self::Liability | Self::Equity)
    }
}

/// One journal leg before persistence.
#[derive(Debug, Clone, PartialEq)]
pub struct JournalLine {
    /// Target account id.
    pub account_id: String,
    /// Debit amount (exact, >= 0).
    pub debit: Decimal,
    /// Credit amount (exact, >= 0).
    pub credit: Decimal,
    /// Optional line description.
    pub description: Option<String>,
}

/// A validated, balanced journal ready to post.
#[derive(Debug, Clone, PartialEq)]
pub struct BalancedJournal {
    /// Legs with each amount rounded HALF_UP 2dp once (Node roundMoney).
    pub lines: Vec<JournalLine>,
    /// Sum of debits (== total_credit, invariant).
    pub total_debit: Decimal,
    /// Sum of credits (== total_debit, invariant).
    pub total_credit: Decimal,
}

/// Report row: per-account debit/credit sums (trial balance) or
/// signed balance = debit - credit (P&L / balance sheet).
#[derive(Debug, Clone, PartialEq)]
pub struct ReportRow {
    /// Account type.
    pub account_type: AccountType,
    /// Sum of debits.
    pub total_debit: Decimal,
    /// Sum of credits.
    pub total_credit: Decimal,
}

impl ReportRow {
    /// Signed balance debit - credit (Node report SQL).
    pub fn balance(&self) -> Decimal {
        self.total_debit - self.total_credit
    }
}

/// Payslip lifecycle (Node payroll.service STATUS_TRANSITIONS).
/// Approved is locked: no further status edits, payments still flow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PayslipStatus {
    /// Generated, editable.
    Draft,
    /// Reviewed, awaiting approval.
    Reviewed,
    /// Approved/finalised (locked).
    Approved,
    /// Cancelled.
    Cancelled,
}

impl PayslipStatus {
    /// Parse Node status text.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "draft" => Some(Self::Draft),
            "reviewed" => Some(Self::Reviewed),
            "approved" => Some(Self::Approved),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }
    /// Node status text.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Reviewed => "reviewed",
            Self::Approved => "approved",
            Self::Cancelled => "cancelled",
        }
    }
}

/// One payslip item line (earnings/deductions).
#[derive(Debug, Clone, PartialEq)]
pub struct PayslipItem {
    /// "earnings" or "deductions" (Node text).
    pub kind: String,
    /// Item label, e.g. "Commission".
    pub label: String,
    /// Exact amount.
    pub amount: Decimal,
}

/// Attendance clock state (admin header clock widget semantics:
/// not-in / working / break / day-done; colour-only status in UI).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockState {
    /// Not clocked in today.
    NotIn,
    /// Clocked in, working.
    Working,
    /// On break.
    OnBreak,
    /// Clocked out for the day.
    DayDone,
}

/// Attendance clock actions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockAction {
    /// Start the day.
    ClockIn,
    /// Start a break.
    BreakStart,
    /// End a break.
    BreakEnd,
    /// End the day.
    ClockOut,
}
