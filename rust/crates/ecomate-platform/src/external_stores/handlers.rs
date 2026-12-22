//! Internal external-stores handlers (Node
//! external-stores.internal.controller.ts): service-token gate
//! fail-closed first, then DTO validation + SQL legs. Generic
//! 404/409 — no store-identity oracle.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use serde::Deserialize;
use serde_json::Value;

use super::{dto, repo};
use crate::error::{ApiError, HandlerResult};
use crate::state::{PlatformState, token_matches};
use ecomate_core::error::HttpError;

fn require_token(state: &PlatformState, headers: &HeaderMap) -> Result<(), ApiError> {
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    if token_matches(provided, &state.internal_token) {
        Ok(())
    } else {
        Err(ApiError(HttpError::unauthorized("Unauthorized")))
    }
}

fn bad(message: &str) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn check_uuid(id: &str) -> Result<(), ApiError> {
    if uuid::Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(bad("Validation failed (uuid is expected)"))
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct ResolveQuery {
    #[serde(rename = "storeId")]
    pub store_id: Option<String>,
    pub provider: Option<String>,
    pub domain: Option<String>,
}

/// GET resolve?storeId= | ?provider=&domain= (Node resolve).
pub async fn resolve(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Query(q): Query<ResolveQuery>,
) -> HandlerResult {
    require_token(&state, &headers)?;
    if let Some(store_id) = q.store_id.filter(|s| !s.is_empty()) {
        let out = state
            .system_read("external-stores.read", |conn| {
                Box::pin(async move { repo::resolve_by_store_id(conn, &store_id).await })
            })
            .await?;
        return Ok(Json(out));
    }
    if q.provider.is_some() || q.domain.is_some() {
        let (Some(provider), Some(domain)) = (q.provider, q.domain) else {
            return Err(bad("provider and domain are required together"));
        };
        if !dto::STORE_PROVIDERS.contains(&provider.as_str()) {
            return Err(bad("Unknown provider"));
        }
        let Some(domain) = dto::normalise_domain(Some(&domain)) else {
            return Err(ApiError(HttpError::not_found(dto::BINDING_NOT_FOUND)));
        };
        let out = state
            .system_read("external-stores.read", |conn| {
                Box::pin(
                    async move { repo::resolve_by_provider_domain(conn, &provider, &domain).await },
                )
            })
            .await?;
        return Ok(Json(out));
    }
    Err(bad("storeId or provider+domain is required"))
}

/// POST claim (201, Node default).
pub async fn claim(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_token(&state, &headers)?;
    let input = dto::parse_claim(&body)?;
    let out = state
        .system_write("external-stores.write", |conn| {
            Box::pin(async move { repo::claim(conn, &input).await })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(out)))
}

/// POST {storeId}/release (200).
pub async fn release(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(store_id): Path<String>,
) -> HandlerResult {
    require_token(&state, &headers)?;
    check_uuid(&store_id)?;
    let out = state
        .system_write("external-stores.write", |conn| {
            Box::pin(async move { repo::release(conn, &store_id).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST {storeId}/status (200).
pub async fn update_status(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(store_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    require_token(&state, &headers)?;
    check_uuid(&store_id)?;
    let status = dto::parse_status(&body)?;
    let out = state
        .system_write("external-stores.write", |conn| {
            Box::pin(async move { repo::update_status(conn, &store_id, &status).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST {storeId}/sync-report (200).
pub async fn sync_report(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(store_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    require_token(&state, &headers)?;
    check_uuid(&store_id)?;
    let input = dto::parse_sync(&body)?;
    let out = state
        .system_write("external-stores.write", |conn| {
            Box::pin(async move { repo::sync_report(conn, &store_id, &input).await })
        })
        .await?;
    Ok(Json(out))
}
