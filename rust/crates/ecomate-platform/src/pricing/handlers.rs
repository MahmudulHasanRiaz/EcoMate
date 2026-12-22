//! Thin pricing handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::Extension;

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, WRITE_ROLES, require_roles};

/// READ_ROLES gate, then 501.
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This pricing operation"))
}

/// WRITE_ROLES (SUPERADMIN+BILLING) gate, then 501.
pub async fn write_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported("This pricing operation"))
}

/// SUPERADMIN-only gate, then 501.
pub async fn super_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &SUPERADMIN_ONLY)?;
    Err(ApiError::not_ported("This pricing operation"))
}
