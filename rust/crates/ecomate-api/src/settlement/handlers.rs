//! Settlement handlers (wave 10 tranche). Remaining courier-
//! settlement/report/reverse/apply-credit legs honest 501.

use std::str::FromStr;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::settlement::COMMISSIONABLE_PURPOSES;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    ActorContext, ApiError, EarningsQuery, LegacyRuleBody, PreviewRuleDto, RulesQuery,
    SetActiveBody,
};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// Settlement handler state.
#[derive(Clone)]
pub struct SettlementState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
}

type HandlerResult = Result<Json<Value>, ApiError>;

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

/// Honest 501 placeholder.
pub(crate) async fn not_yet() -> HandlerResult {
    Err(ApiError::not_ported("this route"))
}

fn money(v: &Value) -> Result<Decimal, ApiError> {
    let raw = match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return Err(ApiError::bad("Invalid money amount")),
    };
    Decimal::from_str(&raw).map_err(|_| ApiError::bad("Invalid money amount"))
}

fn opt_money(v: &Option<Value>) -> Result<Option<Option<Decimal>>, ApiError> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(other) => Ok(Some(Some(money(other)?))),
    }
}

/// GET /api/hr/commissions/v2/purposes — OrderStatus rows.
pub(crate) async fn purposes(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::purposes(conn, tenant_id, &COMMISSIONABLE_PURPOSES).await })
    })
    .await?;
    Ok(Json(json!(rows)))
}

/// POST /api/hr/commissions/v2/rules/preview — {summary} with
/// Node validate messages (employee/status DB checks included).
pub(crate) async fn preview_rule(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<PreviewRuleDto>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    if dto.employee_id.is_empty() {
        return Err(ApiError::bad("Employee is required"));
    }
    if !COMMISSIONABLE_PURPOSES.contains(&dto.purpose.as_str()) {
        return Err(ApiError::bad(format!(
            "Commission action must be one of: {}",
            COMMISSIONABLE_PURPOSES.join(", ")
        )));
    }
    let amount = money(&dto.amount)?;
    if amount <= Decimal::ZERO {
        return Err(ApiError::bad("Commission amount must be greater than zero"));
    }
    if dto.amount_type == "percent" && amount > Decimal::from(100) {
        return Err(ApiError::bad("Percentage cannot exceed 100"));
    }
    if !matches!(dto.amount_type.as_str(), "fixed" | "percent") {
        return Err(ApiError::bad(
            "amountType must be one of the following values: fixed, percent",
        ));
    }
    let basis = dto.value_basis.as_deref().unwrap_or("order_total");
    if !matches!(basis, "order_total" | "subtotal") {
        return Err(ApiError::bad(
            "Value basis must be one of: order_total, subtotal",
        ));
    }
    match (dto.minimum_count, dto.threshold_period.as_deref()) {
        (Some(_), None) => return Err(ApiError::bad("A minimum count requires a period")),
        (None, Some(_)) => return Err(ApiError::bad("A period requires a minimum count")),
        (Some(min), Some(period)) => {
            if min <= 0 {
                return Err(ApiError::bad(
                    "Minimum count must be a positive whole number",
                ));
            }
            if !matches!(period, "daily" | "weekly" | "monthly" | "yearly") {
                return Err(ApiError::bad(
                    "Period must be one of: daily, weekly, monthly, yearly",
                ));
            }
        }
        (None, None) => {}
    }
    let min_order = opt_money(&dto.min_order_amount)?.flatten();
    let cap = opt_money(&dto.cap_per_order)?.flatten();
    for (label, value) in [("Minimum order amount", min_order), ("Cap per order", cap)] {
        if value.is_some_and(|v| v < Decimal::ZERO) {
            return Err(ApiError::bad(format!("{label} cannot be negative")));
        }
    }
    // Employee existence + display name + purpose status exists.
    let employee_id = dto.employee_id.clone();
    let purpose = dto.purpose.clone();
    let display: Option<Option<String>> = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            use sqlx::Row;
            let row = sqlx::query(
                "SELECT NULLIF(TRIM(COALESCE(up.\"firstName\",'') || ' ' || \
                     COALESCE(up.\"lastName\",'')),'' ) AS name \
                     FROM \"Employee\" e \
                     LEFT JOIN \"UserProfile\" up \
                     ON up.\"betterAuthUserId\" = e.\"betterAuthUserId\" \
                     AND up.tenant_id = $1::uuid \
                     WHERE e.tenant_id = $1::uuid AND e.id = $2 LIMIT 1",
            )
            .bind(tenant_id)
            .bind(&employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some(row) = row else { return Ok(None) };
            let status: Option<i64> = sqlx::query_scalar(
                "SELECT 1::bigint FROM \"OrderStatus\" \
                     WHERE tenant_id = $1::uuid AND name = $2 LIMIT 1",
            )
            .bind(tenant_id)
            .bind(&purpose)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if status.is_none() {
                return Err(ApiError::bad(format!(
                    "'{purpose}' is not an order status in this installation."
                )));
            }
            Ok(Some(row.get::<Option<String>, _>("name")))
        })
    })
    .await?;
    let Some(display) = display else {
        return Err(ApiError(HttpError::not_found("Employee not found")));
    };
    Ok(Json(json!({
        "summary": repo::describe_rule(
            display.as_deref(),
            &dto.purpose,
            &dto.amount_type,
            amount,
            dto.minimum_count,
            dto.threshold_period.as_deref(),
            min_order,
            cap,
        )
    })))
}

fn is_active_filter(q: &RulesQuery) -> Option<bool> {
    q.is_active.as_ref().map(|v| v == "true")
}

/// GET /api/hr/commissions/v2/rules
pub(crate) async fn list_rules_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RulesQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (employee_id, is_active) = (q.employee_id.clone(), is_active_filter(&q));
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::list_rules_v2(conn, tenant_id, employee_id.as_deref(), is_active).await
        })
    })
    .await?;
    Ok(Json(json!(rows)))
}

/// GET /api/hr/commissions/v2/rules/:id
pub(crate) async fn get_rule_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::get_rule_v2(conn, tenant_id, &id).await })
    })
    .await?;
    row.map(Json)
        .ok_or_else(|| ApiError(HttpError::not_found("Commission rule not found")))
}

/// GET /api/hr/commissions/rules
pub(crate) async fn list_legacy_rules(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RulesQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (employee_id, is_active) = (q.employee_id.clone(), is_active_filter(&q));
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::list_legacy_rules(conn, tenant_id, employee_id.as_deref(), is_active).await
        })
    })
    .await?;
    Ok(Json(json!(rows)))
}

fn legacy_input(body: &LegacyRuleBody) -> Result<repo::LegacyRuleInput<'_>, ApiError> {
    Ok(repo::LegacyRuleInput {
        employee_id: body.employee_id.as_deref(),
        trigger_status_id: body.trigger_status_id.as_ref().map(|v| v.as_str()),
        amount_type: body.amount_type.as_deref(),
        amount: body.amount.as_ref().map(money).transpose()?,
        value_basis: body.value_basis.as_ref().map(|v| v.as_str()),
        min_order_amount: opt_money(&body.min_order_amount)?,
        cap_per_order: opt_money(&body.cap_per_order)?,
        is_active: body.is_active,
    })
}

/// POST /api/hr/commissions/rules
pub(crate) async fn create_legacy_rule(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Json(body): Json<LegacyRuleBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    if body.employee_id.as_deref().is_none_or(|v| v.is_empty()) {
        return Err(ApiError::bad("employeeId should not be empty"));
    }
    let actor_id = actor.and_then(|Extension(a)| a.0);
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::create_legacy_rule(conn, tenant_id, &legacy_input(&body)?, actor_id.as_deref())
                .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// PATCH /api/hr/commissions/rules/:id
pub(crate) async fn update_legacy_rule(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<LegacyRuleBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::update_legacy_rule(conn, tenant_id, &id, &legacy_input(&body)?).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// POST /api/hr/commissions/rules/:id/active
pub(crate) async fn set_legacy_active(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<SetActiveBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo::set_legacy_active(conn, tenant_id, &id, body.is_active).await })
    })
    .await?;
    Ok(Json(row))
}

/// DELETE /api/hr/commissions/rules/:id
pub(crate) async fn delete_legacy_rule(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo::delete_legacy_rule(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/hr/commissions/earnings
pub(crate) async fn list_earnings(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<EarningsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let page = q.page.unwrap_or(1).max(1);
    let per_page = q.per_page.unwrap_or(20).clamp(1, 100);
    let (employee_id, reversed, in_payroll) = (
        q.employee_id.clone(),
        q.reversed.clone(),
        q.in_payroll.clone(),
    );
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo::list_earnings(
                conn,
                tenant_id,
                employee_id.as_deref(),
                reversed.as_deref(),
                in_payroll.as_deref(),
                page,
                per_page,
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/customers/:id/credit
pub(crate) async fn customer_credit(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo::credit_profile(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}
