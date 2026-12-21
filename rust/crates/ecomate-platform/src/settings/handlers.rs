//! Thin settings handlers. NOTE: Node GET /api/settings returns
//! effective config (defaults merged, secrets masked) from cache;
//! this port returns stored non-secret sections — defaults/masking
//! merge is the labelled remaining slice (coverage doc).

use axum::Json;
use axum::extract::{Extension, State};
use serde_json::{Value, json};

use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, require_read};
use crate::state::PlatformState;

/// GET /api/settings (READ_ROLES) — stored non-secret sections.
pub async fn get_settings(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let map = state
        .read(&op, "settings.get", |conn| {
            Box::pin(async move { repo::non_secret_settings(conn).await })
        })
        .await?;
    Ok(Json(Value::Object(map)))
}

/// GET /api/settings/retention (READ_ROLES)
pub async fn get_retention(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let value = state
        .read(&op, "settings.retention", |conn| {
            Box::pin(async move { repo::setting_value(conn, "retention_settings").await })
        })
        .await?;
    Ok(Json(json!(value)))
}

/// Registered honest 501 (settings writes + secret sections).
pub async fn not_ported() -> HandlerResult {
    Err(ApiError::not_ported("This settings operation"))
}
