//! Thin subscriptions handlers.

use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use serde_json::json;

use super::dto::{SubscriptionListQuery, normalise_status};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_read};
use crate::state::PlatformState;
use crate::tenants::dto::{clamp_limit, clamp_page, like_pattern};

/// GET /api/billing/subscriptions (READ_ROLES)
pub async fn list_subscriptions(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<SubscriptionListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let status =
        normalise_status(q.status.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    let pattern = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(like_pattern);
    let (data, total) = state
        .read(&op, "billing.subscriptions", |conn| {
            Box::pin(async move {
                repo::list_subscriptions(conn, page, limit, status.as_deref(), pattern.as_deref())
                    .await
            })
        })
        .await?;
    Ok(Json(json!({
        "data": data,
        "meta": { "page": page, "limit": limit, "total": total,
                  "totalPages": (total + limit - 1) / limit }
    })))
}

/// Registered honest 501 (billing writes/money slices).
pub async fn not_ported() -> HandlerResult {
    Err(ApiError::not_ported("This billing operation"))
}
