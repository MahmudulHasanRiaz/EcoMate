//! Thin HR-ledger handlers (Node hr-ledgers.controller.ts /
//! service; SQL in repo.rs).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct HrLedgersState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn actor_id(actor: &Option<Extension<AuthUser>>) -> Option<String> {
    actor.as_ref().map(|Extension(a)| a.user_id.clone())
}

async fn list_impl(
    s: HrLedgersState,
    t: Uuid,
    kind: &'static str,
    q: LedgerQuery,
) -> HandlerResult {
    let (page, per_page) = page_params(&q);
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::list(
                conn,
                t,
                kind,
                page,
                per_page,
                q.employee_id.as_deref(),
                q.status.as_deref(),
            )
            .await
        })
    })
    .await?;
    let total_pages = if per_page > 0 {
        (total as f64 / per_page as f64).ceil() as i64
    } else {
        0
    };
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": total_pages}
    })))
}

async fn create_impl(
    s: HrLedgersState,
    t: Uuid,
    kind: &'static str,
    body: CreateLedgerBody,
    actor: Option<String>,
) -> HandlerResult {
    let amount = validate_create(&body, kind)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo::create(conn, t, kind, &body, &amount, actor.as_deref()).await })
    })
    .await?;
    Ok(Json(row))
}

async fn approve_impl(
    s: HrLedgersState,
    t: Uuid,
    kind: &'static str,
    id: String,
    actor: Option<String>,
) -> HandlerResult {
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { repo::approve(conn, t, kind, &id, actor.as_deref()).await })
    })
    .await?;
    Ok(Json(row))
}

pub async fn list_earnings(
    State(s): State<HrLedgersState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<LedgerQuery>,
) -> HandlerResult {
    list_impl(s, tenant(&ctx)?, "earning", q).await
}
pub async fn create_earning(
    State(s): State<HrLedgersState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<AuthUser>>,
    Json(body): Json<CreateLedgerBody>,
) -> HandlerResult {
    create_impl(s, tenant(&ctx)?, "earning", body, actor_id(&actor)).await
}
pub async fn approve_earning(
    State(s): State<HrLedgersState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    approve_impl(s, tenant(&ctx)?, "earning", p1, actor_id(&actor)).await
}
pub async fn list_deductions(
    State(s): State<HrLedgersState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<LedgerQuery>,
) -> HandlerResult {
    list_impl(s, tenant(&ctx)?, "deduction", q).await
}
pub async fn create_deduction(
    State(s): State<HrLedgersState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<AuthUser>>,
    Json(body): Json<CreateLedgerBody>,
) -> HandlerResult {
    create_impl(s, tenant(&ctx)?, "deduction", body, actor_id(&actor)).await
}
pub async fn approve_deduction(
    State(s): State<HrLedgersState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    approve_impl(s, tenant(&ctx)?, "deduction", p1, actor_id(&actor)).await
}
