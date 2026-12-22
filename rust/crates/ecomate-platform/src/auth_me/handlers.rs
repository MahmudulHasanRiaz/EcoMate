//! Thin auth_me handlers: Node role gate first, then honest 501
//! until the SQL leg lands (never fake). Pure rules in dto.rs.

use axum::extract::Extension;

use crate::error::{ApiError, HandlerResult};
use crate::operator::OperatorContext;

use axum::Json;
use ecomate_core::error::HttpError;
use serde_json::json;

/// GET /api/auth/me: any authenticated operator incl. READONLY.
pub async fn me(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    let op = ctx
        .map(|Extension(o)| o)
        .ok_or_else(|| ApiError(HttpError::unauthorized("Unauthorized")))?;
    Ok(Json(json!({ "id": op.id, "role": op.role })))
}

/// Own-profile writes / logout / change-password: gate, legs 501.
pub async fn me_write(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    if ctx.is_none() {
        return Err(ApiError(HttpError::unauthorized("Unauthorized")));
    }
    Err(ApiError::not_ported("This auth operation"))
}
