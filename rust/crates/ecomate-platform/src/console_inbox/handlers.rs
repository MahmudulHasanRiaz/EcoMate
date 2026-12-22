//! Thin console_inbox handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::Extension;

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
