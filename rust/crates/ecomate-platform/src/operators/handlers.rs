//! Thin operators handlers (SUPERADMIN only, Node parity).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_core::user_activity::{activity_lookup, merge_activity};
use serde_json::{Value, json};

use super::dto::{OperatorListQuery, role_matrix};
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

/// Best-effort central activity enrichment (`lastActiveAt` +
/// `twoFactorEnabled`, real auth data — see ecomate-core
/// user_activity). Central down / token absent = fields stay
/// null and the list still renders: an enrichment outage must
/// never blank or lock the users page.
async fn enrich_activity(state: &PlatformState, users: &mut [Value]) {
    if users.is_empty() || state.internal_token.is_empty() {
        merge_activity(users, &[], "id");
        return;
    }
    let (ids, emails) = activity_lookup(users, "id");
    let base = std::env::var("AUTH_INTERNAL_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("AUTH_SERVICE_URL")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "http://auth:4200".to_string());
    let activity = async {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .ok()?;
        let resp = client
            .post(format!(
                "{}/internal/users/activity",
                base.trim_end_matches('/')
            ))
            .header("x-platform-service-token", &*state.internal_token)
            .json(&json!({ "ids": ids, "emails": emails }))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: Value = resp.json().await.ok()?;
        body.get("users").and_then(Value::as_array).cloned()
    }
    .await
    .unwrap_or_default();
    merge_activity(users, &activity, "id");
}

/// GET /api/users/roles (SUPERADMIN) — Node {roles: ROLE_MATRIX}:
/// matrix objects {role, description, capabilities[{area, access,
/// note?}]} (dto::role_matrix, ported verbatim from Node main).
pub async fn roles(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_superadmin(&ctx)?;
    Ok(Json(json!({ "roles": role_matrix() })))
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
    let role = q
        .role
        .as_deref()
        .map(|r| r.trim().to_uppercase())
        .filter(|r| !r.is_empty());
    let status = q
        .status
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty());
    let (mut data, total) = state
        .read(&op, "users.list", |conn| {
            Box::pin(async move {
                repo::list_operators(
                    conn,
                    page,
                    limit,
                    role.as_deref(),
                    status.as_deref(),
                    pattern.as_deref(),
                )
                .await
            })
        })
        .await?;
    enrich_activity(&state, &mut data).await;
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
    // Central ids are 32-char alphanumeric, not uuids — never
    // UUID-gate this lookup (see OperatorContext note).
    if id.trim().is_empty() || id.len() > 200 {
        return Err(ApiError(HttpError::bad_request("Invalid user id")));
    }
    let detail_id = id.clone();
    let mut user = state
        .read(&op, "users.detail", |conn| {
            Box::pin(async move { repo::detail_operator(conn, &detail_id).await })
        })
        .await?
        .ok_or_else(|| ApiError::not_found("User"))?;
    enrich_activity(&state, std::slice::from_mut(&mut user)).await;
    Ok(Json(user))
}
