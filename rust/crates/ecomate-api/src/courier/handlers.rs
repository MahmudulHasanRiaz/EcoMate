//! Thin handlers. Pure validation real; provider/SQL legs honest
//! 501 until parity lands (coverage doc). Credentials are never
//! selected in list reads; reveal is its own guarded leg.

use axum::{Json, extract::Path, http::StatusCode};
use ecomate_domain::courier::{CourierError, is_supported_courier};
use serde_json::{Value, json};

use super::dto::UpdateCourierEnabledDto;

/// Placeholder until parity leg lands.
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (Batch 6 lane C skeleton)" })),
    )
}

fn unknown_courier(courier: &str) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "statusCode": 400,
            "message": CourierError::UnknownCourier(courier.to_string()).to_string(),
        })),
    )
}

/// POST /api/couriers/dispatch/{courier} — courier validation real,
/// booking leg (account resolve, collectable, provider API)
/// honest 501.
pub(crate) async fn dispatch(
    Path(courier): Path<String>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if !is_supported_courier(&courier) {
        return Err(unknown_courier(&courier));
    }
    Ok(not_yet().await)
}

/// PATCH /api/couriers/credentials/{courier}/enabled — courier
/// validation real, write leg honest 501.
pub(crate) async fn set_enabled(
    Path(courier): Path<String>,
    Json(dto): Json<UpdateCourierEnabledDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if !is_supported_courier(&courier) {
        return Err(unknown_courier(&courier));
    }
    let _enabled = dto.enabled;
    Ok(not_yet().await)
}
