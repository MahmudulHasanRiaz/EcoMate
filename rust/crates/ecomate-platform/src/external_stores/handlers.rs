//! Thin external_stores handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::State;
use axum::http::HeaderMap;

use crate::error::{ApiError, HandlerResult};
use crate::state::{PlatformState, token_matches};

/// Internal service-token gate (fail closed), then 501.
pub async fn internal_np(State(state): State<PlatformState>, headers: HeaderMap) -> HandlerResult {
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    if !token_matches(provided, &state.internal_token) {
        return Err(ApiError(ecomate_core::error::HttpError::unauthorized(
            "Unauthorized",
        )));
    }
    Err(ApiError::not_ported("This external-stores operation"))
}
