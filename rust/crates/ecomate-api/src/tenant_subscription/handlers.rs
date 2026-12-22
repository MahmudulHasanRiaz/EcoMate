//! Thin handlers: extract -> service -> map. Honest 501
//! until the SQL/service leg lands (wave 6 sweep).

use axum::{Json, http::StatusCode};
use serde_json::{Value, json};

/// Placeholder until parity leg lands (PLAN section 3).
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (wave 6 sweep: tenant-subscription)" })),
    )
}
