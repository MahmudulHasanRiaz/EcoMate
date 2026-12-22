//! Thin domains handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::{Extension, State};
use axum::http::HeaderMap;

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, require_roles};
use crate::state::{PlatformState, token_matches};

/// READ_ROLES gate, then 501.
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This domains operation"))
}

/// SUPERADMIN-only gate, then 501.
pub async fn super_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &SUPERADMIN_ONLY)?;
    Err(ApiError::not_ported("This domains operation"))
}

/// Domain recheck gate (SUPERADMIN/SUPPORT/BILLING), then 501.
pub async fn recheck_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &["SUPERADMIN", "SUPPORT", "BILLING"])?;
    Err(ApiError::not_ported("This domains operation"))
}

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
    Err(ApiError::not_ported("This domains operation"))
}
