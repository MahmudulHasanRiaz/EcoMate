//! Thin activity-log handlers (Node activity-logs.service.ts
//! list/actors/categories; recording interceptor is not a route).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ActivityLogsState {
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

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub search: Option<String>,
    #[serde(rename = "actorUserId")]
    pub actor_user_id: Option<String>,
    pub category: Option<String>,
    #[serde(rename = "entityType")]
    pub entity_type: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub page: Option<String>,
    #[serde(rename = "perPage")]
    pub per_page: Option<String>,
}

pub async fn list(
    State(s): State<ActivityLogsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Node: page=max(1,page??1), perPage=min(100,max(1,perPage??25));
    // NaN propagates to a DB error (500 class), mirrored below.
    // f64::max swallows NaN; JS Math.max propagates it.
    let js_max = |a: f64, b: f64| {
        if a.is_nan() || b.is_nan() {
            f64::NAN
        } else {
            a.max(b)
        }
    };
    let js_min = |a: f64, b: f64| {
        if a.is_nan() || b.is_nan() {
            f64::NAN
        } else {
            a.min(b)
        }
    };
    let page = js_max(1.0, js_number(q.page.as_deref()).unwrap_or(1.0));
    let per_page = js_min(
        100.0,
        js_max(1.0, js_number(q.per_page.as_deref()).unwrap_or(25.0)),
    );
    if !page.is_finite() || !per_page.is_finite() {
        return Err(ApiError::internal());
    }
    // Invalid from/to: Node toISOString RangeError -> 500.
    let wall = |v: &Option<String>| -> Result<Option<String>, ApiError> {
        match v.as_deref().filter(|s| !s.is_empty()) {
            None => Ok(None),
            Some(s) => js_date_wall(s).map(Some).ok_or_else(ApiError::internal),
        }
    };
    let from_wall = wall(&q.from)?;
    let to_wall = wall(&q.to)?;
    let (search, actor, category, entity) = (
        q.search.clone(),
        q.actor_user_id.clone(),
        q.category.clone(),
        q.entity_type.clone(),
    );
    let limit = per_page as i64;
    let offset = ((page - 1.0) * per_page) as i64;
    let (items, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::list(
                conn,
                t,
                &repo::ListFilters {
                    search: search.as_deref(),
                    actor_user_id: actor.as_deref(),
                    category: category.as_deref(),
                    entity_type: entity.as_deref(),
                    from_wall,
                    to_wall,
                },
                limit,
                offset,
            )
            .await
        })
    })
    .await?;
    Ok(Json(json!({
        "items": items, "total": total, "page": page,
        "perPage": per_page,
        "totalPages": (total as f64 / per_page).ceil() as i64
    })))
}

pub async fn actors(
    State(s): State<ActivityLogsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::actors(conn, t).await })
    })
    .await?;
    Ok(Json(json!(rows)))
}

pub async fn categories(
    State(s): State<ActivityLogsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::categories(conn, t).await })
    })
    .await?;
    Ok(Json(json!(rows)))
}
