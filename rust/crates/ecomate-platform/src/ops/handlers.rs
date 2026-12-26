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

use super::dto::{clamp_search_limit, clamp_window_days, prometheus_text, validate_search_q};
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
            Box::pin(async move { repo::overview(conn, 30).await })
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

/// Metrics overview query (?window=days, Node clamp 1..=365).
#[derive(Deserialize)]
pub struct OverviewQuery {
    window: Option<String>,
}

/// GET /api/metrics/overview?window=.. (READ_ROLES).
pub async fn metrics_overview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<OverviewQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let window_days = clamp_window_days(q.window.as_deref());
    let overview = state
        .read(&op, "ops.metrics", |conn| {
            Box::pin(async move { repo::overview(conn, window_days).await })
        })
        .await?;
    Ok(Json(overview))
}

/// Search query (?q=&type=&status=&limit=).
#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
    #[serde(rename = "type")]
    type_filter: Option<String>,
    status: Option<String>,
    limit: Option<String>,
}

/// GET /api/search (READ_ROLES, q 2-100 chars). Unknown type ->
/// empty groups; status upper-cased (Node), limit clamp 1..=50.
pub async fn search(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<SearchQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let term =
        validate_search_q(q.q.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    let type_filter = q
        .type_filter
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let status = q
        .status
        .as_deref()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty());
    let limit = clamp_search_limit(q.limit.as_deref());
    let out = state
        .read(&op, "ops.search", |conn| {
            Box::pin(async move {
                repo::search(
                    conn,
                    &term,
                    type_filter.as_deref(),
                    status.as_deref(),
                    limit,
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}
