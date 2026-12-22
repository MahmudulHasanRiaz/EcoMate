//! Ops handlers: health (DB ping + domain counts), Prometheus
//! scrape, metrics overview, console search. READ_ROLES gates
//! preserved from the Node controllers / prior mounts.

use axum::Json;
use axum::extract::{Extension, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::json;

use super::dto::{prometheus_text, validate_search_q};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_read};
use crate::state::PlatformState;

/// GET /api/health: DB ping Node 2s budget; degraded = 503.
/// Domain-config block = TenantDomain counts (fail-soft: omitted
/// when the count query itself fails, status still from ping).
pub async fn health(State(state): State<PlatformState>) -> Response {
    let db_ok = tokio::time::timeout(std::time::Duration::from_millis(2_000), state.db.ping())
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
    let mut body = json!({
        "status": if db_ok { "ok" } else { "degraded" },
        "service": "platform-api",
        "timestamp": ts,
        "database": if db_ok { "ok" } else { "failed" },
    });
    if db_ok {
        let domains = tokio::time::timeout(
            std::time::Duration::from_millis(2_000),
            state.system_read("ops.health", |conn| {
                Box::pin(async move { repo::domain_counts(conn).await })
            }),
        )
        .await
        .ok()
        .and_then(|r| r.ok());
        if let Some(domains) = domains {
            body["domains"] = domains;
        }
    }
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(body)).into_response()
}

/// GET /api/metrics: Prometheus text exposition (READ_ROLES).
pub async fn metrics(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> Result<Response, ApiError> {
    let op = require_read(&ctx)?;
    let overview = state
        .read(&op, "ops.metrics", |conn| {
            Box::pin(async move { repo::overview(conn).await })
        })
        .await?;
    Ok((
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        prometheus_text(&overview),
    )
        .into_response())
}

/// GET /api/metrics/overview: JSON aggregates (READ_ROLES).
pub async fn metrics_overview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let overview = state
        .read(&op, "ops.metrics", |conn| {
            Box::pin(async move { repo::overview(conn).await })
        })
        .await?;
    Ok(Json(overview))
}

/// Search query.
#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
}

/// GET /api/search?q=.. (READ_ROLES, q 2-100 chars).
pub async fn search(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<SearchQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let term =
        validate_search_q(q.q.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    let out = state
        .read(&op, "ops.search", |conn| {
            Box::pin(async move { repo::search(conn, &term).await })
        })
        .await?;
    Ok(Json(out))
}
