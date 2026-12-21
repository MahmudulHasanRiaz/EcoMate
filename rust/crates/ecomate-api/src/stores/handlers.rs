//! Thin handlers. Pure validation real; DB/provider legs honest
//! 501 until SQL parity lands (coverage doc).

use axum::{Json, http::StatusCode};
use ecomate_domain::stores::{STORE_KINDS, StoresError};
use serde_json::{Value, json};

use super::dto::{CreateStoreDto, UpdateStoreDto};

/// Placeholder until parity leg lands.
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (Batch 6 lane C skeleton)" })),
    )
}

fn bad_request(message: String) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "statusCode": 400, "message": message })),
    )
}

/// POST /api/stores — kind validation real (Node IsIn), create leg
/// (identity fingerprint 409, credential encryption, provisioning)
/// honest 501.
pub(crate) async fn create(
    Json(dto): Json<CreateStoreDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if !STORE_KINDS.contains(&dto.kind.as_str()) {
        return Err(bad_request(StoresError::InvalidKind.to_string()));
    }
    if dto.name.trim().is_empty() || dto.name.chars().count() > 255 {
        return Err(bad_request(
            "name must be shorter than or equal to 255 characters".to_string(),
        ));
    }
    let _ = (
        &dto.domain,
        &dto.provider_store_id,
        &dto.credentials,
        &dto.callback_base_url,
    );
    Ok(not_yet().await)
}

/// PATCH /api/stores/{id} — initialSyncPolicy validation real
/// (BR-05), update leg honest 501.
pub(crate) async fn update(
    Json(dto): Json<UpdateStoreDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if let Some(policy) = &dto.initial_sync_policy
        && policy != "adopt_existing"
    {
        return Err(bad_request(
            StoresError::InvalidInitialSyncPolicy.to_string(),
        ));
    }
    let _ = (
        &dto.name,
        &dto.settings,
        dto.auto_sync_enabled,
        &dto.logo_url,
        &dto.sync_scope,
        &dto.sync_direction,
    );
    Ok(not_yet().await)
}
