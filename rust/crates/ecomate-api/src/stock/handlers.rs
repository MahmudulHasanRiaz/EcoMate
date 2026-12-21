//! Thin handlers: extract -> service -> map. Skeleton 501 until SQL leg lands.

use axum::{Json, http::StatusCode};
use serde_json::{Value, json};

/// Placeholder until parity leg lands (PLAN section 3).
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (Batch 2 lane C skeleton)" })),
    )
}
