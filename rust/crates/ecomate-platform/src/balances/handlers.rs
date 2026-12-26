//! Balances handlers (wave 28 lane 2): Node role gates first
//! (READ_ROLES reads, WRITE_ROLES adjust/top-up), then real SQL
//! legs in repo.rs inside the audit-mandatory platform tx.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::Value;

use super::repo::{self, Kind};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;
use crate::tenants::dto::{clamp_limit, clamp_page};

/// Balance-card ledger paging (`?ledgerPage=&ledgerLimit=`).
#[derive(Debug, Default, Deserialize)]
pub struct BalanceQuery {
    #[serde(rename = "ledgerPage")]
    pub ledger_page: Option<String>,
    #[serde(rename = "ledgerLimit")]
    pub ledger_limit: Option<String>,
}

/// Top-up history paging (`?page=&limit=`).
#[derive(Debug, Default, Deserialize)]
pub struct PageQuery {
    pub page: Option<String>,
    pub limit: Option<String>,
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

async fn overview(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    kind: Kind,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "balances.overview", |conn| {
            Box::pin(async move { repo::overview(conn, kind).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/email-balance/overview
pub async fn email_overview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    overview(state, ctx, Kind::Email).await
}

/// GET /api/sms-balance/overview
pub async fn sms_overview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    overview(state, ctx, Kind::Sms).await
}

async fn tenant_balance(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    id: String,
    kind: Kind,
    q: BalanceQuery,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let ledger_page = clamp_page(q.ledger_page.as_deref());
    let ledger_limit = clamp_limit(q.ledger_limit.as_deref());
    let out = state
        .read(&op, "balances.tenant", |conn| {
            Box::pin(async move {
                repo::tenant_balance(conn, kind, &id, ledger_page, ledger_limit).await
            })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/tenants/{id}/email-balance
pub async fn email_balance(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Query(q): Query<BalanceQuery>,
) -> HandlerResult {
    tenant_balance(state, ctx, id, Kind::Email, q).await
}

/// GET /api/tenants/{id}/sms-balance
pub async fn sms_balance(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Query(q): Query<BalanceQuery>,
) -> HandlerResult {
    tenant_balance(state, ctx, id, Kind::Sms, q).await
}

async fn adjust(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    id: String,
    kind: Kind,
    body: Value,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    // Node DTO: whole-credit delta (also accepts amount/credits).
    let raw = body
        .get("delta")
        .or_else(|| body.get("amount"))
        .or_else(|| body.get("credits"));
    let Some(raw) = raw else {
        return Err(bad("delta is required"));
    };
    let delta = match raw.as_i64() {
        Some(v) => v,
        None => match raw.as_f64() {
            Some(v) if v.is_finite() && v.fract() == 0.0 => v as i64,
            _ => return Err(bad("delta must be a whole number of credits")),
        },
    };
    let note = body
        .get("note")
        .or_else(|| body.get("reason"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if note.as_ref().is_some_and(|n| n.chars().count() > 500) {
        return Err(bad("note must be shorter than or equal to 500 characters"));
    }
    let actor_id = op.id.clone();
    let out = state
        .write(&op, "balances.adjust", |conn| {
            Box::pin(async move {
                repo::adjust(conn, kind, &id, delta, note.as_deref(), &actor_id).await
            })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/email-balance/adjust
pub async fn email_adjust(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    adjust(state, ctx, id, Kind::Email, body).await
}

/// POST /api/tenants/{id}/sms-balance/adjust
pub async fn sms_adjust(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    adjust(state, ctx, id, Kind::Sms, body).await
}

async fn list_topups(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    id: String,
    kind: Kind,
    q: PageQuery,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let out = state
        .read(&op, "balances.topups", |conn| {
            Box::pin(async move { repo::list_topups(conn, kind, &id, page, limit).await })
        })
        .await?;
    Ok(Json(out))
}

/// GET /api/tenants/{id}/email-topups
pub async fn email_topups(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    list_topups(state, ctx, id, Kind::Email, q).await
}

/// GET /api/tenants/{id}/sms-topups
pub async fn sms_topups(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    list_topups(state, ctx, id, Kind::Sms, q).await
}

async fn create_topup(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    id: String,
    kind: Kind,
    body: Value,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let raw = body.get("amountBDT").or_else(|| body.get("amount"));
    let Some(raw) = raw else {
        return Err(bad("amountBDT is required"));
    };
    // Exact decimal token -> poisha HALF_UP once (never float math).
    let text = match raw {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.trim().to_string(),
        _ => return Err(bad("amountBDT must be a positive number")),
    };
    let amount_poisha = repo::parse_poisha(&text)
        .filter(|v| *v > 0 && *v <= 10_000_000_000)
        .ok_or_else(|| bad("amountBDT must be a positive number"))?;
    let out = state
        .write(&op, "balances.topup.create", |conn| {
            Box::pin(async move { repo::create_topup(conn, kind, &id, amount_poisha).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/email-topups
pub async fn email_create_topup(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    create_topup(state, ctx, id, Kind::Email, body).await
}

/// POST /api/tenants/{id}/sms-topups
pub async fn sms_create_topup(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    create_topup(state, ctx, id, Kind::Sms, body).await
}
