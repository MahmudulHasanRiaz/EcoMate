//! Internal handlers: service-token guard (timing-safe), system tx.

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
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

/// Strong ETag over the registry payload (domains + tenants;
/// generatedAt excluded or it would never match). DefaultHasher
/// with fixed keys is deterministic for a given payload; the tag
/// is opaque to pollers, who only echo it back.
fn registry_etag(domains: &serde_json::Value, tenants: &[serde_json::Value]) -> String {
    use std::hash::{Hash, Hasher};
    let body =
        serde_json::to_string(&json!({"domains": domains, "tenants": tenants})).unwrap_or_default();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    body.hash(&mut hasher);
    format!("\"{:016x}-{}\"", hasher.finish(), body.len())
}

/// GET /api/internal/tenants/registry
/// Phase 8: ETag/If-None-Match — an unchanged registry answers
/// 304 with no body, so the 60s poll per replica stops shipping
/// the full O(tenants x websites) JSON when nothing changed.
/// (The payload is still computed to hash it; delta/DB-side
/// versioning is the next step, not claimed here.)
pub async fn registry(
    State(state): State<PlatformState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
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
    let etag = registry_etag(&domains, &tenants);
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim() == etag || v.trim() == "*")
    {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response());
    }
    Ok((
        [(header::ETAG, etag)],
        Json(json!({
            "generatedAt": generated_at,
            "domains": domains,
            "tenants": tenants,
        })),
    )
        .into_response())
}

#[cfg(test)]
mod registry_etag_tests {
    use super::registry_etag;
    use serde_json::json;

    #[test]
    fn etag_stable_for_same_payload_and_changes_with_content() {
        let d = json!({"primaryDomain": "primary.example"});
        let t = vec![json!({"id": "1", "slug": "a"})];
        assert_eq!(registry_etag(&d, &t), registry_etag(&d, &t));
        let t2 = vec![json!({"id": "1", "slug": "b"})];
        assert_ne!(registry_etag(&d, &t), registry_etag(&d, &t2));
        let d2 = json!({"primaryDomain": "renamed.example"});
        assert_ne!(registry_etag(&d, &t), registry_etag(&d2, &t));
    }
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
    let primary = std::env::var("SAAS_PRIMARY_DOMAIN").unwrap_or_default();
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
