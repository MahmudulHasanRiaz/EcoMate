//! Thin operators handlers (SUPERADMIN only, Node parity).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde_json::json;
use uuid::Uuid;

use super::dto::{OperatorListQuery, PLATFORM_ROLES};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_roles};
use crate::state::PlatformState;
use crate::tenants::dto::{clamp_limit, clamp_page, like_pattern};

fn require_superadmin(
    ctx: &Option<Extension<OperatorContext>>,
) -> Result<OperatorContext, ApiError> {
    require_roles(ctx, &["SUPERADMIN"])
}

/// GET /api/users/roles (SUPERADMIN) — role names; Node returns
/// {roles: ROLE_MATRIX} (matrix body remaining, coverage doc).
pub async fn roles(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_superadmin(&ctx)?;
    Ok(Json(json!({ "roles": PLATFORM_ROLES })))
}

/// GET /api/users (SUPERADMIN)
pub async fn list_operators(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<OperatorListQuery>,
) -> HandlerResult {
    let op = require_superadmin(&ctx)?;
    let page = clamp_page(q.page.as_deref());
    let limit = clamp_limit(q.limit.as_deref());
    let pattern = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(like_pattern);
    let (data, total) = state
        .read(&op, "users.list", |conn| {
            Box::pin(async move {
                repo::list_operators(
                    conn,
                    page,
                    limit,
                    q.role.as_deref(),
                    q.status.as_deref(),
                    pattern.as_deref(),
                )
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

/// GET /api/users/:id (SUPERADMIN)
pub async fn detail_operator(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_superadmin(&ctx)?;
    let id = id.parse::<Uuid>().map_err(|_| {
        ApiError(HttpError::bad_request(
            "Validation failed (uuid is expected)",
        ))
    })?;
    let user = state
        .read(&op, "users.detail", |conn| {
            Box::pin(async move { repo::detail_operator(conn, id).await })
        })
        .await?
        .ok_or_else(|| ApiError::not_found("User"))?;
    Ok(Json(user))
}

/// Registered honest 501 (operator writes/invites/sessions).
pub async fn not_ported() -> HandlerResult {
    Err(ApiError::not_ported("This users operation"))
}
