//! Pure accounting/payroll/attendance rules (Node main `69d487c`).

use rust_decimal::{Decimal, RoundingStrategy};

use super::errors::AccountingError;
use super::model::{
    AccountType, BalancedJournal, ClockAction, ClockState, JournalLine, PayslipItem, PayslipStatus,
    ReportRow,
};

/// Round HALF_UP to 2dp once (Node `roundMoney`, DEC-13).
pub fn round_money(v: Decimal) -> Decimal {
    v.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Validate + balance a journal. Precedence/messages exact Node:
/// empty -> per-line both/neither -> total debit == total credit.
/// Each leg rounded HALF_UP 2dp before summing (Node roundMoney
/// per leg, exact addMoney sums; float residue never replicated).
pub fn validate_journal(lines: &[JournalLine]) -> Result<BalancedJournal, AccountingError> {
    if lines.is_empty() {
        return Err(AccountingError::EmptyJournal);
    }
    let mut rounded = Vec::with_capacity(lines.len());
    for line in lines {
        if line.debit > Decimal::ZERO && line.credit > Decimal::ZERO {
            return Err(AccountingError::BothSides);
        }
        if line.debit == Decimal::ZERO && line.credit == Decimal::ZERO {
            return Err(AccountingError::NeitherSide);
        }
        rounded.push(JournalLine {
            account_id: line.account_id.clone(),
            debit: round_money(line.debit),
            credit: round_money(line.credit),
            description: line.description.clone(),
        });
    }
    let total_debit: Decimal = rounded.iter().map(|l| l.debit).sum();
    let total_credit: Decimal = rounded.iter().map(|l| l.credit).sum();
    if total_debit != total_credit {
        return Err(AccountingError::Unbalanced);
    }
    Ok(BalancedJournal {
        lines: rounded,
        total_debit,
        total_credit,
    })
}

/// Period gate: closed period rejects; entry date (y,m,d) must lie
/// within [start, end] inclusive (Node createEntryTx order:
/// closed check before account checks, date check after group).
pub fn check_period_open(is_closed: bool) -> Result<(), AccountingError> {
    if is_closed {
        return Err(AccountingError::PeriodClosed);
    }
    Ok(())
}

/// Entry-date-within-period check on calendar dates.
pub fn check_entry_date(
    entry: (i32, u32, u32),
    start: (i32, u32, u32),
    end: (i32, u32, u32),
) -> Result<(), AccountingError> {
    if entry < start || entry > end {
        return Err(AccountingError::DateOutsidePeriod);
    }
    Ok(())
}

/// Group accounts cannot be posted to directly.
pub fn check_postable(is_group: bool, name: &str, code: &str) -> Result<(), AccountingError> {
    if is_group {
        return Err(AccountingError::GroupAccount {
            name: name.to_string(),
            code: code.to_string(),
        });
    }
    Ok(())
}

/// Trial-balance totals (exact; Node summed Number() floats —
/// divergence pinned in tests, exact value wins).
pub fn trial_balance_totals(rows: &[ReportRow]) -> (Decimal, Decimal) {
    (
        rows.iter().map(|r| r.total_debit).sum(),
        rows.iter().map(|r| r.total_credit).sum(),
    )
}

/// P&L totals: income/expense by |balance|, net = income - expense.
pub fn profit_and_loss_totals(rows: &[ReportRow]) -> (Decimal, Decimal, Decimal) {
    let mut income = Decimal::ZERO;
    let mut expense = Decimal::ZERO;
    for r in rows {
        match r.account_type {
            AccountType::Income => income += r.balance().abs(),
            AccountType::Expense => expense += r.balance().abs(),
            _ => {}
        }
    }
    (income, expense, income - expense)
}

/// Balance-sheet totals by |balance| per type.
pub fn balance_sheet_totals(rows: &[ReportRow]) -> (Decimal, Decimal, Decimal) {
    let (mut assets, mut liabilities, mut equity) = (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    for r in rows {
        match r.account_type {
            AccountType::Asset => assets += r.balance().abs(),
            AccountType::Liability => liabilities += r.balance().abs(),
            AccountType::Equity => equity += r.balance().abs(),
            _ => {}
        }
    }
    (assets, liabilities, equity)
}

/// Payslip transition gate. Node map: reviewed<-[draft],
/// approved<-[reviewed], cancelled<-[draft, reviewed].
/// Approved/cancelled are terminal (approved locked).
pub fn payslip_transition(
    from: PayslipStatus,
    to_raw: &str,
) -> Result<PayslipStatus, AccountingError> {
    let to = PayslipStatus::parse(to_raw)
        .filter(|s| *s != PayslipStatus::Draft)
        .ok_or_else(|| AccountingError::InvalidTransitionTo(to_raw.to_string()))?;
    let allowed = match to {
        PayslipStatus::Reviewed => from == PayslipStatus::Draft,
        PayslipStatus::Approved => from == PayslipStatus::Reviewed,
        PayslipStatus::Cancelled => {
            matches!(from, PayslipStatus::Draft | PayslipStatus::Reviewed)
        }
        PayslipStatus::Draft => false,
    };
    if !allowed {
        return Err(AccountingError::InvalidTransition {
            from: from.as_str().to_string(),
            to: to.as_str().to_string(),
        });
    }
    Ok(to)
}

/// Salary expense on approval excludes Commission earnings lines
/// (commissions post their own expense at accrual; including them
/// double-counts). Exact; Node Math.round(x*100)/100 float pinned.
pub fn salary_expense_amount(total_earnings: Decimal, items: &[PayslipItem]) -> Decimal {
    let commission: Decimal = items
        .iter()
        .filter(|i| i.kind == "earnings" && i.label == "Commission")
        .map(|i| i.amount)
        .sum();
    round_money(total_earnings - commission)
}

/// Payroll period identity YYYY-MM from period start (UTC y/m in
/// Node computePeriodKey; caller passes Dhaka date-only parts).
pub fn period_key(year: i32, month: u32) -> String {
    format!("{year}-{month:02}")
}

/// Payslip list summary outstanding = netPay - totalPaid (exact).
pub fn outstanding(net_pay: Decimal, total_paid: Decimal) -> Decimal {
    round_money(net_pay - total_paid)
}

/// Attendance clock state machine. Invalid action = error, state
/// unchanged (caller must not persist).
pub fn clock_transition(
    state: ClockState,
    action: ClockAction,
) -> Result<ClockState, AccountingError> {
    use ClockAction::*;
    use ClockState::*;
    match (state, action) {
        (NotIn, ClockIn) => Ok(Working),
        (Working, BreakStart) => Ok(OnBreak),
        (OnBreak, BreakEnd) => Ok(Working),
        (Working, ClockOut) | (OnBreak, ClockOut) => Ok(DayDone),
        (DayDone, ClockIn) => Ok(Working), // re-clock-in same day
        _ => Err(AccountingError::Clock(format!(
            "Invalid clock action {action:?} from state {state:?}"
        ))),
    }
}

/// Worked minutes = clock-out - clock-in - break minutes, floored
/// at zero. Inputs are minutes since midnight (Dhaka local).
pub fn worked_minutes(clock_in: i64, clock_out: i64, break_minutes: i64) -> i64 {
    (clock_out - clock_in - break_minutes).max(0)
}

/// List pagination clamp (Node accounting entries: page>=1,
/// perPage 1..=100 default 10; payroll payslips default 20).
pub fn clamp_pagination(page: Option<i64>, per_page: Option<i64>, default_per: i64) -> (i64, i64) {
    (
        page.unwrap_or(1).max(1),
        per_page.unwrap_or(default_per).clamp(1, 100),
    )
}
