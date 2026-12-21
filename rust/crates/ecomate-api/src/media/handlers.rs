//! Thin handlers. Pure validation real; storage/DB legs
//! honest 501 until parity lands (SETTINGS-COVERAGE.md).

use axum::{Json, extract::Query, http::StatusCode};
use ecomate_domain::media::{normalize_folder, validate_resize_params};
use serde::Deserialize;
use serde_json::{Value, json};

use super::dto::{FolderDto, UploadFromUrlDto};

/// Placeholder until parity leg lands.
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (wave 3 lane C skeleton)" })),
    )
}

fn bad_request(message: String) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "statusCode": 400, "message": message })),
    )
}

/// Resize query params (Node names).
#[derive(Debug, Default, Deserialize)]
pub struct ResizeQuery {
    /// Source path.
    pub path: Option<String>,
    /// Width.
    pub w: Option<String>,
    /// Height.
    pub h: Option<String>,
    /// Quality.
    pub q: Option<String>,
    /// Fit.
    pub fit: Option<String>,
    /// Version.
    pub v: Option<String>,
}

/// Image resize: full param validation real, sharp-equivalent
/// processing leg 501 (benchmark gate in PLAN section 1).
pub(crate) async fn resize(
    Query(query): Query<ResizeQuery>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    validate_resize_params(
        query.path.as_deref(),
        query.w.as_deref(),
        query.h.as_deref(),
        query.q.as_deref(),
        query.fit.as_deref(),
        query.v.as_deref(),
    )
    .map_err(|e| bad_request(e.to_string()))?;
    Ok(not_yet().await)
}

/// Upload from URL: url + folder gates real, fetch/ingest 501.
pub(crate) async fn upload_from_url(
    Json(dto): Json<UploadFromUrlDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if dto.url.as_deref().is_none_or(|u| u.is_empty()) {
        return Err(bad_request("url is required".into()));
    }
    normalize_folder(dto.folder.as_deref()).map_err(|e| bad_request(e.to_string()))?;
    let _ = (&dto.filename, &dto.alt);
    Ok(not_yet().await)
}

/// Folder write: normalizeFolder gate real, persist leg 501.
pub(crate) async fn folder_write(
    Json(dto): Json<FolderDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    normalize_folder(dto.folder.as_deref()).map_err(|e| bad_request(e.to_string()))?;
    if dto.to.is_some() {
        normalize_folder(dto.to.as_deref()).map_err(|e| bad_request(e.to_string()))?;
    }
    Ok(not_yet().await)
}
