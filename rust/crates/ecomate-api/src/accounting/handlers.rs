//! Thin accounting/payroll handlers: extract -> domain rules ->
//! tenant tx -> repo -> Node shape. Guards (AccountingEnabledGuard,
//! RequiresFeature admin_accounting/admin_payroll, permissions
//! view_accounting/post_journal_accounting/manage_payroll) are
//! enforced by the guard layer lane; route table records them.

use std::str::FromStr;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::accounting::{
    JournalLine, PayslipStatus, balance_sheet_totals, check_entry_date, check_period_open,
    check_postable, clamp_pagination, payslip_transition, profit_and_loss_totals,
    trial_balance_totals, validate_journal,
};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    ActorContext, ApiError, CreateEntryBody, EntriesQuery, PayslipStatusBody, PayslipsQuery,
    ReportQuery,
};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// Accounting handler state.
#[derive(Clone)]
pub struct AccountingState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
}

fn tenant_uuid(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

fn read_opts() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}

type HandlerResult = Result<Json<Value>, ApiError>;

fn parse_money(v: &Value) -> Result<Decimal, ApiError> {
    // Exact: JSON number repr / string straight to Decimal, no f64.
    let raw = match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return Err(ApiError(HttpError::bad_request("Invalid money amount"))),
    };
    Decimal::from_str(&raw).map_err(|_| ApiError(HttpError::bad_request("Invalid money amount")))
}

/// Date prefix (y,m,d) of an ISO date/datetime string.
fn date_prefix(s: &str) -> Option<(i32, u32, u32)> {
    let mut it = s.get(..10)?.split('-');
    Some((
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
    ))
}

/// GET /api/accounting/entries — {data, meta} envelope (Node).
pub async fn list_entries(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<EntriesQuery>,
) -> HandlerResult {
    if q.page.is_some_and(|p| p < 1) || q.per_page.is_some_and(|p| p < 1) {
        return Err(ApiError(HttpError::bad_request(
            "Page and perPage must be positive numbers",
        )));
    }
    let tenant_id = tenant_uuid(&ctx)?;
    let (page, per_page) = clamp_pagination(q.page, q.per_page, 10);
    let period_id = q.period_id.clone();
    let (data, total) = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::list_entries(conn, tenant_id, page, per_page, period_id.as_deref()).await
        })
    })
    .await?;
    Ok(Json(json!({
        "data": data,
        "meta": { "total": total, "page": page, "perPage": per_page,
                  "totalPages": (total + per_page - 1) / per_page }
    })))
}

/// GET /api/accounting/entries/:id
pub async fn get_entry(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let id2 = id.clone();
    let entry = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::get_entry(conn, tenant_id, &id2).await })
    })
    .await?;
    entry
        .map(Json)
        .ok_or_else(|| ApiError::not_found_msg(format!("Journal entry with ID {id} not found")))
}

/// POST /api/accounting/entries — balanced double-entry posting.
pub async fn create_entry(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Json(body): Json<CreateEntryBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let lines: Result<Vec<JournalLine>, ApiError> = body
        .lines
        .iter()
        .map(|l| {
            Ok(JournalLine {
                account_id: l.account_id.clone(),
                debit: parse_money(&l.debit)?,
                credit: parse_money(&l.credit)?,
                description: l.description.clone(),
            })
        })
        .collect();
    let journal = validate_journal(&lines?)?;
    let entry_ymd = date_prefix(&body.entry_date)
        .ok_or_else(|| ApiError(HttpError::bad_request("Invalid entryDate")))?;
    let created_by = actor.and_then(|Extension(a)| a.0);
    let entry = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let period = repo::get_period(conn, tenant_id, &body.period_id)
                .await?
                .ok_or_else(|| {
                    ApiError::not_found_msg(format!(
                        "Financial period with ID {} not found",
                        body.period_id
                    ))
                })?;
            check_period_open(period.is_closed)?;
            for line in &journal.lines {
                let (name, code, is_group) =
                    repo::get_account_flags(conn, tenant_id, &line.account_id)
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found_msg(format!(
                                "Account with ID {} not found",
                                line.account_id
                            ))
                        })?;
                check_postable(is_group, &name, &code)?;
            }
            check_entry_date(entry_ymd, period.start, period.end)?;
            repo::insert_entry(
                conn,
                tenant_id,
                &body.period_id,
                &body.entry_date,
                entry_ymd,
                &body.description,
                body.reference_no.as_deref(),
                created_by.as_deref(),
                &journal,
                false,
            )
            .await
        })
    })
    .await?;
    Ok(Json(entry))
}

/// DELETE /api/accounting/entries/:id
pub async fn delete_entry(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let id2 = id.clone();
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo::delete_entry(conn, tenant_id, &id2).await })
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found_msg(format!(
            "Journal entry with ID {id} not found"
        )));
    }
    Ok(Json(json!({ "deleted": true })))
}

async fn report(
    state: &AccountingState,
    ctx: &Option<Extension<TenantContext>>,
    period_id: Option<String>,
    kind: &'static str,
) -> Result<Vec<(Value, ecomate_domain::accounting::ReportRow)>, ApiError> {
    let tenant_id = tenant_uuid(ctx)?;
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(
            async move { repo::report_rows(conn, tenant_id, period_id.as_deref(), kind).await },
        )
    })
    .await
}

/// GET /api/accounting/reports/trial-balance?periodId=
pub async fn trial_balance(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ReportQuery>,
) -> HandlerResult {
    let rows = report(&state, &ctx, q.period_id, "trial").await?;
    let just: Vec<_> = rows.iter().map(|(_, r)| r.clone()).collect();
    let (td, tc) = trial_balance_totals(&just);
    let accounts: Vec<Value> = rows
        .iter()
        .map(|(a, r)| {
            json!({ "account": a, "type": r.account_type.as_str(),
                    "total_debit": r.total_debit.to_string(),
                    "total_credit": r.total_credit.to_string() })
        })
        .collect();
    Ok(Json(json!({ "accounts": accounts,
                    "totalDebit": td.to_string(), "totalCredit": tc.to_string() })))
}

/// GET /api/accounting/reports/profit-and-loss?periodId=
pub async fn profit_and_loss(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ReportQuery>,
) -> HandlerResult {
    let rows = report(&state, &ctx, q.period_id, "pnl").await?;
    let just: Vec<_> = rows.iter().map(|(_, r)| r.clone()).collect();
    let (income, expense, net) = profit_and_loss_totals(&just);
    let shape = |want: &str| -> Vec<Value> {
        rows.iter()
            .filter(|(_, r)| r.account_type.as_str() == want)
            .map(|(a, r)| json!({ "account": a, "type": want, "balance": r.balance().to_string() }))
            .collect()
    };
    Ok(Json(json!({
        "incomeAccounts": shape("income"), "expenseAccounts": shape("expense"),
        "totalIncome": income.to_string(), "totalExpense": expense.to_string(),
        "netProfit": net.to_string()
    })))
}

/// GET /api/accounting/reports/balance-sheet?periodId=
pub async fn balance_sheet(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ReportQuery>,
) -> HandlerResult {
    let rows = report(&state, &ctx, q.period_id, "bs").await?;
    let just: Vec<_> = rows.iter().map(|(_, r)| r.clone()).collect();
    let (assets, liabilities, equity) = balance_sheet_totals(&just);
    let shape = |want: &str| -> Vec<Value> {
        rows.iter()
            .filter(|(_, r)| r.account_type.as_str() == want)
            .map(|(a, r)| json!({ "account": a, "type": want, "balance": r.balance().to_string() }))
            .collect()
    };
    Ok(Json(json!({
        "assetAccounts": shape("asset"), "liabilityAccounts": shape("liability"),
        "equityAccounts": shape("equity"), "totalAssets": assets.to_string(),
        "totalLiabilities": liabilities.to_string(), "totalEquity": equity.to_string()
    })))
}

/// GET /api/accounting/reports/ledger/:accountId?periodId=
pub async fn account_ledger(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(account_id): Path<String>,
    Query(q): Query<ReportQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let aid = account_id.clone();
    let bundle = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::account_ledger(conn, tenant_id, &aid, q.period_id.as_deref()).await
        })
    })
    .await?;
    let (account, entries, td, tc) = bundle.ok_or_else(|| {
        ApiError::not_found_msg(format!("Account with ID {account_id} not found"))
    })?;
    Ok(Json(json!({ "account": account, "entries": entries,
                    "totalDebit": td.to_string(), "totalCredit": tc.to_string() })))
}

/// GET /api/accounts (chart of accounts list)
pub async fn list_accounts(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::list_rows(conn, tenant_id, "Account", "t.code").await })
    })
    .await?;
    Ok(Json(json!(rows)))
}

/// GET /api/financial-periods
pub async fn list_periods(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::list_rows(conn, tenant_id, "FinancialPeriod", "t.\"startDate\"").await
        })
    })
    .await?;
    Ok(Json(json!(rows)))
}

/// GET /api/payroll/payslips (page slice; summary leg remaining)
pub async fn list_payslips(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PayslipsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (page, per_page) = clamp_pagination(q.page, q.per_page, 20);
    let _ = (q.period_key, q.employee_id); // filter legs: coverage doc
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::list_rows(conn, tenant_id, "Payslip", "t.\"createdAt\" DESC").await
        })
    })
    .await?;
    let total = rows.len() as i64;
    let start = ((page - 1) * per_page) as usize;
    let data: Vec<Value> = rows
        .into_iter()
        .skip(start)
        .take(per_page as usize)
        .collect();
    Ok(Json(
        json!({ "data": data, "meta": { "total": total, "page": page,
        "perPage": per_page, "totalPages": (total + per_page - 1) / per_page } }),
    ))
}

/// GET /api/payroll/payslips/:id
pub async fn get_payslip(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let id2 = id.clone();
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::get_row(conn, tenant_id, "Payslip", &id2).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found_msg(format!("Payslip with ID {id} not found")))
}

/// PATCH /api/payroll/payslips/:id/status — lifecycle gate exact;
/// compensation-expense posting on approve/cancel is the money
/// leg remaining (501 after gate passes, never silent).
pub async fn set_payslip_status(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<PayslipStatusBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let id2 = id.clone();
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::get_row(conn, tenant_id, "Payslip", &id2).await })
    })
    .await?;
    let row =
        row.ok_or_else(|| ApiError::not_found_msg(format!("Payslip with ID {id} not found")))?;
    let from = row
        .get("status")
        .and_then(Value::as_str)
        .and_then(PayslipStatus::parse)
        .ok_or_else(|| ApiError(HttpError::internal()))?;
    payslip_transition(from, &body.status)?;
    Err(ApiError::not_ported(
        "payslip status money legs (compensation expense post/reverse)",
    ))
}

/// Honest 501 placeholder handler factory for remaining legs.
pub async fn not_ported() -> HandlerResult {
    Err(ApiError::not_ported("this route"))
}
