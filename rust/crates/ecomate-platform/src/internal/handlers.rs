//! Internal handlers: service-token guard (timing-safe), system tx.

use axum::Json;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::json;

use super::dto::{HostKind, classify_host};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::state::{PlatformState, token_matches};

pub(crate) fn guard(state: &PlatformState, headers: &HeaderMap) -> Result<(), ApiError> {
    // Node clients send the internal secret as
    // x-platform-service-token (registry, worker relays) or
    // Authorization: Bearer (auth-service SMS relay contract);
    // same secret, same timing-safe check either way.
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok())
        .or_else(|| {
            headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer "))
        });
    if token_matches(provided, &state.internal_token) {
        Ok(())
    } else {
        Err(ApiError(HttpError::unauthorized("Unauthorized")))
    }
}

/// GET /api/internal/tenants/registry
pub async fn registry(State(state): State<PlatformState>, headers: HeaderMap) -> HandlerResult {
    guard(&state, &headers)?;
    let now = time::OffsetDateTime::now_utc();
    let generated_at = now
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let wall = generated_at.trim_end_matches('Z').to_string();
    let now_ms = (now.unix_timestamp_nanos() / 1_000_000) as i64;
    let (domains, tenants) = state
        .system_read("internal.read", |conn| {
            Box::pin(async move { repo::registry_payload(conn, &wall, now_ms).await })
        })
        .await?;
    Ok(Json(json!({
        "generatedAt": generated_at,
        "domains": domains,
        "tenants": tenants,
    })))
}

/// Resolve-host query.
#[derive(Debug, Deserialize)]
pub struct ResolveQuery {
    /// Host to resolve.
    pub host: Option<String>,
}

/// GET /api/internal/tenants/resolve-host?host=
pub async fn resolve_host(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<ResolveQuery>,
) -> HandlerResult {
    guard(&state, &headers)?;
    let host = q.host.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let host = host.ok_or_else(|| ApiError(HttpError::bad_request("host is required")))?;
    // Primary domain env parity: SAAS_PRIMARY_DOMAIN default ecomate.bd.
    let primary = std::env::var("SAAS_PRIMARY_DOMAIN").unwrap_or_else(|_| "ecomate.bd".into());
    let found = match classify_host(host, &primary) {
        HostKind::Unknown => None,
        HostKind::Slug(slug) => {
            state
                .system_read("internal.read", |conn| {
                    Box::pin(async move { repo::tenant_by_slug(conn, &slug).await })
                })
                .await?
        }
        HostKind::Custom(custom) => {
            state
                .system_read("internal.read", |conn| {
                    Box::pin(async move { repo::tenant_by_domain(conn, &custom).await })
                })
                .await?
        }
    };
    match found {
        Some(v) if v["status"] != "DELETED" => Ok(Json(v)),
        _ => Err(ApiError::not_found("Tenant host")),
    }
}

/// GET /api/internal/settings/organization-limit
pub async fn organization_limit(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> HandlerResult {
    guard(&state, &headers)?;
    let value = state
        .system_read("internal.read", |conn| {
            Box::pin(async move {
                crate::settings::repo::setting_value(conn, "organization_limit").await
            })
        })
        .await?;
    Ok(Json(json!(value)))
}
