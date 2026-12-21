//! Thin handlers. DB legs honest 501 until SQL parity lands;
//! pure money/state rules live in ecomate-domain::billing and are
//! golden-tested there. Never fake a billing response.

use axum::{Json, http::StatusCode};
use serde_json::{Value, json};

/// Placeholder until the SQL parity leg lands.
#[allow(dead_code)]
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (Batch 5 lane B skeleton)" })),
    )
}
