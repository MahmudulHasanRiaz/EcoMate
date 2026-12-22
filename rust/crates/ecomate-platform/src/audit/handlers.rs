//! Thin audit handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::Extension;

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, WRITE_ROLES, require_roles};

/// READ_ROLES gate, then 501.
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This audit operation"))
}

use axum::extract::Query;
use ecomate_core::error::HttpError;
use serde::Deserialize;

use super::dto::validate_export_format;

/// Format query.
#[derive(Deserialize)]
pub struct FormatQuery {
    format: Option<String>,
}

/// GET /api/audit/export: EXPORT_ROLES + format validation, leg 501.
pub async fn export_audit(
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<FormatQuery>,
) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    validate_export_format(q.format.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    Err(ApiError::not_ported("Audit export"))
}
