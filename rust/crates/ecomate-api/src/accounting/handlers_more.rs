//! Wave 10 accounting/payroll handlers tranche.

use std::str::FromStr;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    AccountBody, AccountsQuery, ActorContext, ApiError, OpeningBalanceBody, PageQuery, PeriodBody,
};
use super::handlers::AccountingState;
use super::{repo_more, repo_payroll};
use crate::tenant_middleware::TenantContext;

type HandlerResult = Result<Json<Value>, ApiError>;

pub(super) fn tenant_uuid(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

pub(super) fn read_opts() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}

/// Node list envelope: {data, meta{total,page,perPage,totalPages}}.
pub fn envelope(data: Vec<Value>, page: i64, per_page: i64) -> Value {
    let total = data.len() as i64;
    let total_pages = ((total + per_page - 1) / per_page).max(1);
    let start = ((page - 1) * per_page).max(0) as usize;
    let slice: Vec<Value> = data
        .into_iter()
        .skip(start)
        .take(per_page as usize)
        .collect();
    json!({ "data": slice, "meta": { "total": total, "page": page,
        "perPage": per_page, "totalPages": total_pages } })
}

fn page_params(q: &PageQuery, default_per: i64, max_per: i64) -> Result<(i64, i64), ApiError> {
    let page = q.page.unwrap_or(1);
    let per_page = q.per_page.unwrap_or(default_per).min(max_per);
    if page < 1 || per_page < 1 {
        return Err(ApiError(HttpError::bad_request(
            "Page and perPage must be positive numbers",
        )));
    }
    Ok((page, per_page))
}

fn money(v: &Value) -> Result<Decimal, ApiError> {
    let raw = match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return Err(ApiError(HttpError::bad_request("Invalid money amount"))),
    };
    Decimal::from_str(&raw).map_err(|_| ApiError(HttpError::bad_request("Invalid money amount")))
}

/// GET /api/accounts?type=&page=&perPage= (envelope, Node exact).
pub async fn list_accounts(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<AccountsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (page, per_page) = page_params(
        &PageQuery {
            page: q.page,
            per_page: q.per_page,
        },
        10,
        200,
    )?;
    let type_filter = q.account_type.clone();
    let rows = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_more::ensure_default_asset_account(conn, tenant_id).await?;
            repo_more::list_accounts(conn, tenant_id, type_filter.as_deref()).await
        })
    })
    .await?;
    Ok(Json(envelope(rows, page, per_page)))
}

/// GET /api/accounts/tree
pub async fn account_tree(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_more::ensure_default_asset_account(conn, tenant_id).await?;
            repo_more::account_tree(conn, tenant_id).await
        })
    })
    .await?;
    Ok(Json(json!(rows)))
}

/// GET /api/accounts/:id
pub async fn get_account(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let id2 = id.clone();
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_more::get_account(conn, tenant_id, &id2).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found_msg(format!("Account with ID {id} not found")))
}

fn account_input(body: &AccountBody) -> repo_more::AccountInput<'_> {
    repo_more::AccountInput {
        code: body.code.as_deref(),
        name: body.name.as_deref(),
        account_type: body.account_type.as_deref(),
        parent_id: body.parent_id.as_ref().map(|v| v.as_str()),
        description: body.description.as_ref().map(|v| v.as_str()),
        is_active: body.is_active,
        is_group: body.is_group,
    }
}

/// POST /api/accounts
pub async fn create_account(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Json(body): Json<AccountBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    for (value, field) in [
        (body.code.as_deref(), "code"),
        (body.name.as_deref(), "name"),
        (body.account_type.as_deref(), "type"),
    ] {
        if value.is_none_or(|v| v.trim().is_empty()) {
            return Err(ApiError(HttpError::bad_request(format!(
                "{field} should not be empty"
            ))));
        }
    }
    let created_by = actor.and_then(|Extension(a)| a.0);
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_more::create_account(
                conn,
                tenant_id,
                &account_input(&body),
                created_by.as_deref(),
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// PUT /api/accounts/:id
pub async fn update_account(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<AccountBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_more::update_account(conn, tenant_id, &id, &account_input(&body)).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// DELETE /api/accounts/:id
pub async fn delete_account(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_more::delete_account(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/financial-periods (envelope, perPage cap 100).
pub async fn list_periods(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (page, per_page) = page_params(&q, 10, 100)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_more::list_periods(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(envelope(rows, page, per_page)))
}

/// POST /api/financial-periods
pub async fn create_period(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<PeriodBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    if body.name.trim().is_empty() {
        return Err(ApiError(HttpError::bad_request("name should not be empty")));
    }
    // Node: dto.startDate > dto.endDate (instant compare). ISO
    // strings with same offset compare lexicographically; parse
    // to epoch via date prefix + time when present.
    if instant_key(&body.start_date) > instant_key(&body.end_date) {
        return Err(ApiError(HttpError::bad_request(
            "Start date must be before end date",
        )));
    }
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_more::create_period(
                conn,
                tenant_id,
                &body.name,
                &body.start_date,
                &body.end_date,
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

fn instant_key(s: &str) -> String {
    // Normalize date-only to midnight so mixed forms compare sane.
    if s.len() == 10 {
        format!("{s}T00:00:00.000Z")
    } else {
        s.to_string()
    }
}

/// GET /api/financial-periods/:id
pub async fn get_period(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let id2 = id.clone();
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_more::get_period_row(conn, tenant_id, &id2).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found_msg(format!("Financial period with ID {id} not found")))
}

/// PATCH /api/financial-periods/:id/close
pub async fn close_period(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    flip(state, ctx, id, true).await
}

/// PATCH /api/financial-periods/:id/open
pub async fn open_period(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    flip(state, ctx, id, false).await
}

async fn flip(
    state: AccountingState,
    ctx: Option<Extension<TenantContext>>,
    id: String,
    close: bool,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_more::flip_period(conn, tenant_id, &id, close).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/opening-balances/:periodId
pub async fn get_opening_balances(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(period_id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_more::opening_balances(conn, tenant_id, &period_id).await })
    })
    .await?;
    Ok(Json(json!(rows)))
}

/// POST /api/opening-balances (both/zero guards Node exact;
/// HALF_UP 2dp once per persisted field).
pub async fn set_opening_balance(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<OpeningBalanceBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let debit_raw = money(&body.debit)?;
    let credit_raw = money(&body.credit)?;
    if debit_raw < Decimal::ZERO || credit_raw < Decimal::ZERO {
        return Err(ApiError(HttpError::bad_request(
            "debit/credit must not be less than 0",
        )));
    }
    if debit_raw > Decimal::ZERO && credit_raw > Decimal::ZERO {
        return Err(ApiError(HttpError::bad_request(
            "Opening balance cannot have both debit and credit",
        )));
    }
    if debit_raw == Decimal::ZERO && credit_raw == Decimal::ZERO {
        return Err(ApiError(HttpError::bad_request(
            "Opening balance must have either debit or credit",
        )));
    }
    let round = |d: Decimal| d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
    let (debit, credit) = (round(debit_raw), round(credit_raw));
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_more::set_opening_balance(
                conn,
                tenant_id,
                &body.account_id,
                &body.period_id,
                debit,
                credit,
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/payroll/salary-structure/:employeeId
pub async fn get_salary_structure(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(employee_id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let eid = employee_id.clone();
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_payroll::active_structure(conn, tenant_id, &eid).await })
    })
    .await?;
    row.map(Json).ok_or_else(|| {
        ApiError::not_found_msg(format!(
            "No active salary structure for employee {employee_id}"
        ))
    })
}

/// GET /api/payroll/salary-structure/history/:employeeId
pub async fn salary_structure_history(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(employee_id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let eid = employee_id.clone();
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_payroll::structure_history(conn, tenant_id, &eid).await })
    })
    .await?;
    rows.map(|r| Json(json!(r)))
        .ok_or_else(|| ApiError::not_found_msg(format!("Employee with ID {employee_id} not found")))
}

/// GET /api/payroll/summary/:employeeId
pub async fn payroll_summary(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(employee_id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let eid = employee_id.clone();
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_payroll::employee_summary(conn, tenant_id, &eid).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError::not_found_msg(format!("Employee with ID {employee_id} not found")))
}

/// GET /api/payroll/payslips/:id/payments
pub async fn payslip_payments(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let id2 = id.clone();
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_payroll::payslip_payments(conn, tenant_id, &id2).await })
    })
    .await?;
    rows.map(|r| Json(json!(r)))
        .ok_or_else(|| ApiError::not_found_msg(format!("Payslip with ID {id} not found")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_total_pages_floor_one() {
        let v = envelope(vec![], 1, 10);
        assert_eq!(v["meta"]["totalPages"], 1);
        assert_eq!(v["meta"]["total"], 0);
    }
}
