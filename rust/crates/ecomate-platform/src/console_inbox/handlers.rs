//! Thin console_inbox handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::{Extension, Path};
use ecomate_core::error::HttpError;

use super::dto;

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, WRITE_ROLES, require_roles};

/// READ_ROLES gate, then 501.
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This console-inbox operation"))
}

/// WRITE_ROLES (SUPERADMIN+BILLING) gate, then 501.
pub async fn write_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported("This console-inbox operation"))
}

/// Public route (no operator), then 501.
pub async fn public_np() -> HandlerResult {
    Err(ApiError::not_ported("This console-inbox operation"))
}

/// Connect-intent: channel allowlist validated, then honest 501
/// (system-tenant wiring leg; Node source 429-limited this lane).
pub async fn connect_intent(
    ctx: Option<Extension<OperatorContext>>,
    Path(channel): Path<String>,
) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    if !dto::channel_ok(&channel) {
        return Err(ApiError(HttpError::bad_request(format!(
            "Unknown channel \"{channel}\""
        ))));
    }
    Err(ApiError::not_ported("Console inbox connect intent"))
}
