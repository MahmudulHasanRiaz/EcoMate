//! Thin ops handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use crate::state::PlatformState;
use axum::extract::{Extension, State};

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, require_roles};

/// READ_ROLES gate, then 501.
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This operation"))
}

use axum::Json;
use axum::extract::Query;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::json;

use super::dto::validate_search_q;
use crate::operator::require_read;

/// GET /api/health: DB ping Node 2s budget; degraded = 503.
/// Domain-config block not yet ported (named gap, body subset).
pub async fn health(State(state): State<PlatformState>) -> Response {
    let db_ok = tokio::time::timeout(std::time::Duration::from_millis(2_000), state.db.ping())
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
    let body = json!({
        "status": if db_ok { "ok" } else { "degraded" },
        "service": "platform-api",
        "timestamp": ts,
        "database": if db_ok { "ok" } else { "failed" },
    });
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(body)).into_response()
}

/// Search query.
#[derive(Deserialize)]
pub struct SearchQuery {
    q: Option<String>,
}

/// GET /api/search: q validation (required, 2-100), leg 501.
pub async fn search(
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<SearchQuery>,
) -> HandlerResult {
    require_read(&ctx)?;
    validate_search_q(q.q.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    Err(ApiError::not_ported("Console search"))
}
