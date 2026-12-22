//! Thin features handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::Extension;

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, WRITE_ROLES, require_roles};

/// READ_ROLES gate, then 501.
pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    Err(ApiError::not_ported("This features operation"))
}

/// WRITE_ROLES (SUPERADMIN+BILLING) gate, then 501.
pub async fn write_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported("This features operation"))
}

use axum::extract::Query;
use ecomate_core::error::HttpError;
use serde::Deserialize;

use super::dto::validate_kind;
use crate::operator::require_read;

/// Kind query.
#[derive(Deserialize)]
pub struct KindQuery {
    kind: Option<String>,
}

/// GET /api/features: kind validation Node-exact, list leg 501.
pub async fn list_features(
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<KindQuery>,
) -> HandlerResult {
    require_read(&ctx)?;
    validate_kind(q.kind.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    Err(ApiError::not_ported("Features list"))
}
