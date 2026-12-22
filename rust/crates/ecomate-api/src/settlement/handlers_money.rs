//! Wave 14 handlers: commission v2 rule writes + courier-settlement
//! read tranche. Remaining routes get named honest 501s below.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::dto::{
    ApiError, BalanceQuery, ExceptionsQuery, InvoiceDetailQuery, InvoiceListQuery, MappingsQuery,
    RuleV2Body, SetActiveBody,
};
use super::handlers::{HandlerResult, SettlementState, money, read_opts, tenant_uuid};
use super::repo_courier::{self, AccountFilter, InvoiceListParams};
use super::repo_courier_detail;
use super::repo_money::{self, RuleV2Fields, RuleV2Patch};
use crate::tenant_middleware::TenantContext;

// ── Body parsing (Node DTO + service messages) ──

fn req_string(v: &Option<Value>, field: &str) -> Result<String, ApiError> {
    match v {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(ApiError::bad(format!("{field} should not be empty"))),
    }
}

/// Absent/null -> None; string -> Some. Non-string = DTO error.
fn opt_string(v: &Option<Value>, field: &str) -> Result<Option<String>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(ApiError::bad(format!("{field} must be a string"))),
    }
}

/// Nullable patch field: absent None, null Some(None), value Some(Some).
fn patch_string(v: &Option<Value>, field: &str) -> Result<Option<Option<String>>, ApiError> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(s.clone()))),
        _ => Err(ApiError::bad(format!("{field} must be a string"))),
    }
}

/// Exact money with Node DTO maxDecimalPlaces: 2.
fn money2(v: &Value, field: &str) -> Result<Decimal, ApiError> {
    let d = money(v)?;
    if d.normalize().scale() > 2 {
        return Err(ApiError::bad(format!(
            "{field} must be a number conforming to the specified constraints"
        )));
    }
    Ok(d)
}

fn opt_money2(v: &Option<Value>, field: &str) -> Result<Option<Option<Decimal>>, ApiError> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(other) => Ok(Some(Some(money2(other, field)?))),
    }
}

fn opt_count(v: &Option<Value>) -> Result<Option<Option<i64>>, ApiError> {
    match v {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::Number(n)) => n
            .as_i64()
            .map(|x| Some(Some(x)))
            .ok_or_else(|| ApiError::bad("Minimum count must be a positive whole number")),
        Some(Value::String(s)) => s
            .trim()
            .parse::<i64>()
            .map(|x| Some(Some(x)))
            .map_err(|_| ApiError::bad("Minimum count must be a positive whole number")),
        _ => Err(ApiError::bad(
            "Minimum count must be a positive whole number",
        )),
    }
}

fn amount_type(v: &Option<Value>) -> Result<Option<String>, ApiError> {
    match opt_string(v, "amountType")? {
        None => Ok(None),
        Some(s) if matches!(s.as_str(), "fixed" | "percent") => Ok(Some(s)),
        Some(_) => Err(ApiError::bad(
            "amountType must be one of the following values: fixed, percent",
        )),
    }
}

fn is_active(v: &Option<Value>) -> Result<Option<bool>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        _ => Err(ApiError::bad("isActive must be a boolean value")),
    }
}

/// POST /api/hr/commissions/v2/rules
pub(crate) async fn create_rule_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<RuleV2Body>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let fields = RuleV2Fields {
        employee_id: req_string(&body.employee_id, "employeeId")?,
        name: opt_string(&body.name, "name")?,
        purpose: req_string(&body.purpose, "purpose")?,
        amount_type: amount_type(&body.amount_type)?
            .ok_or_else(|| ApiError::bad("amountType should not be empty"))?,
        amount: match &body.amount {
            Some(v) if !v.is_null() => money2(v, "amount")?,
            _ => return Err(ApiError::bad("Commission amount must be greater than zero")),
        },
        value_basis: opt_string(&body.value_basis, "valueBasis")?
            .unwrap_or_else(|| "order_total".to_string()),
        min_order_amount: opt_money2(&body.min_order_amount, "minOrderAmount")?.flatten(),
        cap_per_order: opt_money2(&body.cap_per_order, "capPerOrder")?.flatten(),
        minimum_count: opt_count(&body.minimum_count)?.flatten(),
        threshold_period: opt_string(&body.threshold_period, "thresholdPeriod")?,
        effective_from: opt_string(&body.effective_from, "effectiveFrom")?,
        effective_to: opt_string(&body.effective_to, "effectiveTo")?,
        is_active: is_active(&body.is_active)?.unwrap_or(true),
    };
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_money::create_rule_v2(conn, tenant_id, &fields).await })
    })
    .await?;
    Ok(Json(row))
}

/// PATCH /api/hr/commissions/v2/rules/:id
pub(crate) async fn update_rule_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<RuleV2Body>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let patch = RuleV2Patch {
        name: patch_string(&body.name, "name")?,
        purpose: opt_string(&body.purpose, "purpose")?,
        amount_type: amount_type(&body.amount_type)?,
        amount: match &body.amount {
            None | Some(Value::Null) => None,
            Some(v) => Some(money2(v, "amount")?),
        },
        value_basis: opt_string(&body.value_basis, "valueBasis")?,
        min_order_amount: opt_money2(&body.min_order_amount, "minOrderAmount")?,
        cap_per_order: opt_money2(&body.cap_per_order, "capPerOrder")?,
        minimum_count: opt_count(&body.minimum_count)?,
        threshold_period: patch_string(&body.threshold_period, "thresholdPeriod")?,
        effective_from: patch_string(&body.effective_from, "effectiveFrom")?,
        effective_to: patch_string(&body.effective_to, "effectiveTo")?,
        is_active: is_active(&body.is_active)?,
    };
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_money::update_rule_v2(conn, tenant_id, &id, &patch).await })
    })
    .await?;
    Ok(Json(row))
}

/// POST /api/hr/commissions/v2/rules/:id/active
pub(crate) async fn set_rule_v2_active(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<SetActiveBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_money::set_rule_v2_active(conn, tenant_id, &id, body.is_active).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// POST /api/hr/commissions/v2/rules/:id/end
pub(crate) async fn end_rule_v2(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_money::end_rule_v2(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

// ── Courier-settlement reads ──

/// Node Number(text) || default, floored where controller floors.
fn num_or(v: &Option<String>, default: i64) -> i64 {
    v.as_deref()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n != 0.0)
        .map(|n| n.floor() as i64)
        .unwrap_or(default)
}

/// Query date -> UTC wall (Node wall(new Date(x))): date-only is
/// UTC midnight; offset instants convert; naive kept as wall.
fn query_wall(raw: &str) -> Result<String, ApiError> {
    let s = raw.trim();
    if s.len() == 10 {
        // Validate via normalize (Dhaka from) is wrong here; check
        // shape then keep date at UTC midnight like new Date().
        let ok = time::OffsetDateTime::parse(
            &format!("{s}T00:00:00Z"),
            &time::format_description::well_known::Rfc3339,
        )
        .is_ok();
        if ok {
            return Ok(format!("{s} 00:00:00.000"));
        }
    }
    repo_money::normalize_bound(s, false, "date")
        .map_err(|_| ApiError::bad(format!("Invalid date: {raw}")))
}

fn iso_ms(t: time::OffsetDateTime) -> String {
    let u = t.to_offset(time::UtcOffset::UTC);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        u.year(),
        u8::from(u.month()),
        u.day(),
        u.hour(),
        u.minute(),
        u.second(),
        u.millisecond()
    )
}

/// GET /api/courier-settlement/overview
pub(crate) async fn courier_overview(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<InvoiceListQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let now = time::OffsetDateTime::now_utc();
    // Node startOfMonth uses server-local time; UTC here (gap noted).
    let (from_wall, from_iso) = match &q.from {
        Some(raw) => {
            let w = query_wall(raw)?;
            (w.clone(), format!("{}Z", w.replacen(' ', "T", 1)))
        }
        None => (
            format!(
                "{:04}-{:02}-01 00:00:00.000",
                now.year(),
                u8::from(now.month())
            ),
            format!(
                "{:04}-{:02}-01T00:00:00.000Z",
                now.year(),
                u8::from(now.month())
            ),
        ),
    };
    let (to_wall, to_iso) = match &q.to {
        Some(raw) => {
            let w = query_wall(raw)?;
            (w.clone(), format!("{}Z", w.replacen(' ', "T", 1)))
        }
        None => (
            iso_ms(now)
                .replacen('T', " ", 1)
                .trim_end_matches('Z')
                .to_string(),
            iso_ms(now),
        ),
    };
    let account = AccountFilter::from_query(q.credential_set_id.as_deref());
    let courier = q.courier.clone();
    let range = json!({ "from": from_iso, "to": to_iso });
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier::overview(
                conn,
                tenant_id,
                &from_wall,
                &to_wall,
                range,
                courier.as_deref(),
                &account,
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices
pub(crate) async fn courier_invoices(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<InvoiceListQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let draft = q.draft.as_deref() == Some("true");
    let params = InvoiceListParams {
        page: num_or(&q.page, 1).max(1),
        limit: num_or(&q.limit, 25).clamp(1, 100),
        state: if draft { None } else { q.state.clone() },
        draft,
        courier: q.courier.clone().filter(|s| !s.is_empty()),
        account: AccountFilter::from_query(q.credential_set_id.as_deref()),
        search: q.search.clone().filter(|s| !s.is_empty()),
        from_wall: q.from.as_deref().map(query_wall).transpose()?,
        to_wall: q.to.as_deref().map(query_wall).transpose()?,
    };
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier::list_invoices(conn, tenant_id, &params).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/balances
pub(crate) async fn courier_balances(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<BalanceQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let account = AccountFilter::from_query(q.credential_set_id.as_deref());
    let courier = q.courier.clone().filter(|s| !s.is_empty());
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier::balances(conn, tenant_id, courier.as_deref(), &account).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/exceptions
pub(crate) async fn courier_exceptions(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ExceptionsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    // Controller: take = min(500, Number(limit) > 0 ? floor : 500).
    let raw_limit = num_or(&q.limit, 500);
    let limit = if raw_limit <= 0 {
        500
    } else {
        raw_limit.min(500)
    };
    let (invoice_id, status, severity) = (
        q.invoice_id.clone().filter(|s| !s.is_empty()),
        q.status.clone().filter(|s| !s.is_empty()),
        q.severity.clone().filter(|s| !s.is_empty()),
    );
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier_detail::list_exceptions(
                conn,
                tenant_id,
                invoice_id.as_deref(),
                status.as_deref(),
                severity.as_deref(),
                limit,
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id
pub(crate) async fn courier_invoice_detail(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<InvoiceDetailQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let page = num_or(&q.rows_page, 1).max(1);
    let limit = num_or(&q.rows_limit, 250).clamp(1, 500);
    let exc_limit = num_or(&q.exceptions_limit, 200).clamp(1, 1000);
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier_detail::invoice_detail(conn, tenant_id, &id, page, limit, exc_limit).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id/historical
pub(crate) async fn courier_historical(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::historical(conn, tenant_id, &id).await })
    })
    .await?;
    row.map(Json).ok_or_else(|| {
        ApiError(HttpError::not_found(
            "No finalization snapshot exists for this invoice",
        ))
    })
}

/// GET /api/courier-settlement/invoices/:id/effective
pub(crate) async fn courier_effective(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::effective(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id/activity
pub(crate) async fn courier_activity(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::list_activity(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/invoices/:id/adjustments
pub(crate) async fn courier_adjustments(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::list_adjustments(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/mappings
pub(crate) async fn courier_mappings(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<MappingsQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let courier = q.courier.clone().filter(|s| !s.is_empty());
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_courier_detail::list_mappings(conn, tenant_id, courier.as_deref()).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET /api/courier-settlement/finance-rules
pub(crate) async fn courier_finance_rules(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_courier_detail::list_finance_rules(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(row))
}

// ── Named honest 501s (remaining settlement surface) ──

macro_rules! not_ported {
    ($name:ident, $route:literal) => {
        pub(crate) async fn $name() -> HandlerResult {
            Err(ApiError::not_ported($route))
        }
    };
}

not_ported!(np_report, "GET /api/hr/commissions/v2/report");
not_ported!(
    np_report_by_rule,
    "GET /api/hr/commissions/v2/report/by-rule"
);
not_ported!(np_report_trend, "GET /api/hr/commissions/v2/report/trend");
not_ported!(
    np_report_drilldown,
    "GET /api/hr/commissions/v2/report/drilldown"
);
not_ported!(np_earning_detail, "GET /api/hr/commissions/v2/earnings/:id");
not_ported!(
    np_reverse_earning,
    "POST /api/hr/commissions/earnings/:id/reverse"
);
not_ported!(
    np_ack_exception,
    "POST /api/courier-settlement/exceptions/:id/acknowledge"
);
not_ported!(np_upload, "POST /api/courier-settlement/invoices/upload");
not_ported!(np_source, "GET /api/courier-settlement/invoices/:id/source");
not_ported!(
    np_create_adjustment,
    "POST /api/courier-settlement/invoices/:id/adjustments"
);
not_ported!(
    np_adjustment_preview,
    "POST /api/courier-settlement/invoices/:id/adjustments/preview"
);
not_ported!(
    np_preview_draft,
    "GET /api/courier-settlement/invoices/:id/preview"
);
not_ported!(
    np_import,
    "POST /api/courier-settlement/invoices/:id/import"
);
not_ported!(
    np_finalize,
    "POST /api/courier-settlement/invoices/:id/finalize"
);
not_ported!(
    np_discard,
    "POST /api/courier-settlement/invoices/:id/discard"
);
not_ported!(
    np_reclaim,
    "POST /api/courier-settlement/invoices/:id/reclaim-stale"
);
not_ported!(
    np_repair,
    "POST /api/courier-settlement/invoices/:id/repair-accounting"
);
not_ported!(
    np_post_accounting,
    "POST /api/courier-settlement/invoices/:id/post-accounting"
);
not_ported!(
    np_reverse_adjustment,
    "POST /api/courier-settlement/adjustments/:id/reverse"
);
not_ported!(np_create_mapping, "POST /api/courier-settlement/mappings");
not_ported!(
    np_activate_mapping,
    "POST /api/courier-settlement/mappings/:id/activate"
);
not_ported!(
    np_deactivate_mapping,
    "POST /api/courier-settlement/mappings/:id/deactivate"
);
not_ported!(
    np_reconciliation,
    "GET /api/courier-settlement/reconciliation"
);
not_ported!(np_row_detail, "GET /api/courier-settlement/rows/:rowId");
not_ported!(
    np_row_match,
    "POST /api/courier-settlement/rows/:rowId/match"
);
not_ported!(
    np_row_revalidate,
    "POST /api/courier-settlement/rows/:rowId/revalidate"
);
not_ported!(
    np_approve_finance_rule,
    "POST /api/courier-settlement/finance-rules"
);
not_ported!(
    np_test_finance_rule,
    "POST /api/courier-settlement/finance-rules/test"
);
not_ported!(
    np_cost_projection,
    "GET /api/courier-settlement/orders/:orderId/cost-projection"
);
not_ported!(np_apply_credit, "POST /api/orders/:id/apply-credit");
