//! Platform media handlers (Node media.controller.ts): reads
//! READ_ROLES, writes SUPERADMIN+BILLING, storage PUT SUPERADMIN
//! only. Upload/from-url honest 501 (multipart + verifyMediaBytes/
//! SVG-sanitize + SSRF fetch seams absent — named, never faked).
//! Tenant-media proxy + public bytes in handlers_tenant.rs.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{dto, repo};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, SUPERADMIN_ONLY, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

pub(crate) fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

pub(crate) fn not_found() -> ApiError {
    ApiError(HttpError::not_found("Media asset not found."))
}

/// ParseUUIDPipe parity for operator routes.
pub(crate) fn check_uuid(id: &str) -> Result<(), ApiError> {
    if uuid::Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(bad("Validation failed (uuid is expected)"))
    }
}

/// Service id shape check (public routes have no UUID pipe; Node
/// service throws 400 'Invalid media id.').
pub(crate) fn check_media_id(id: &str) -> Result<(), ApiError> {
    let ok = id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if ok {
        Ok(())
    } else {
        Err(bad("Invalid media id."))
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub q: Option<String>,
    pub kind: Option<String>,
    pub folder: Option<String>,
    pub mime: Option<String>,
    pub limit: Option<String>,
    pub offset: Option<String>,
}

pub async fn list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let params = dto::clamp_list(
        q.q.as_deref(),
        q.kind.as_deref(),
        q.folder.as_deref(),
        q.mime.as_deref(),
        q.limit.as_deref(),
        q.offset.as_deref(),
    )?;
    let out = state
        .read(&op, "media.read", |conn| {
            Box::pin(async move { repo::list(conn, &params).await })
        })
        .await?;
    Ok(Json(out))
}

pub async fn detail(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let out = state
        .read(&op, "media.read", |conn| {
            Box::pin(async move { repo::detail(conn, &id).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

pub async fn folders(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "media.read", |conn| {
            Box::pin(async move { repo::folders(conn).await })
        })
        .await?;
    Ok(Json(out))
}

pub async fn stats(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "media.read", |conn| {
            Box::pin(async move { repo::stats(conn).await })
        })
        .await?;
    Ok(Json(out))
}

pub async fn usage(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let out = state
        .read(&op, "media.read", |conn| {
            Box::pin(async move { repo::usage(conn, &id).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

/// Effective settings from stored scalars + env (shared by GET,
/// PUT response, and local-driver root resolution). Node
/// getSettings is fail-soft: DB unavailable -> defaults + warn.
pub(crate) async fn effective_settings(
    state: &PlatformState,
    op: Option<&OperatorContext>,
) -> Value {
    let stored = match op {
        Some(op) => {
            state
                .read(op, "media.read", |conn| {
                    Box::pin(async move { repo::stored_settings(conn).await })
                })
                .await
        }
        None => {
            state
                .system_read("media.read", |conn| {
                    Box::pin(async move { repo::stored_settings(conn).await })
                })
                .await
        }
    };
    let (driver, path) = match stored {
        Ok(pair) => pair,
        Err(e) => {
            tracing::warn!(error = ?e.0.message, "PlatformSetting.media unavailable; using defaults");
            (None, None)
        }
    };
    dto::effective_settings(
        driver.as_deref(),
        path.as_deref(),
        std::env::var("MEDIA_STORAGE_DRIVER").ok().as_deref(),
        std::env::var("MEDIA_LOCAL_PATH").ok().as_deref(),
        &dto::public_base_url(),
        dto::max_bytes(),
    )
}

pub async fn storage_get(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    Ok(Json(effective_settings(&state, Some(&op)).await))
}

pub async fn storage_put(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    // UpdateStorageSettingsDto: driver in {local,r2}, localPath
    // string <=500 or null (clear); absent = keep.
    let driver = match body.get("driver") {
        None | Some(Value::Null) => None,
        Some(Value::String(d)) if d == "local" || d == "r2" => Some(d.clone()),
        Some(_) => {
            return Err(ApiError(HttpError::validation(vec![
                "driver must be one of the following values: local, r2".into(),
            ])));
        }
    };
    let local_path: Option<Option<String>> = match body.get("localPath") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(p)) if p.chars().count() <= 500 => Some(Some(p.trim().to_string())),
        Some(_) => {
            return Err(ApiError(HttpError::validation(vec![
                "localPath must be shorter than or equal to 500 characters".into(),
            ])));
        }
    };
    let (stored_driver, stored_path) = state
        .write(&op, "media.write", |conn| {
            Box::pin(async move {
                repo::upsert_settings(
                    conn,
                    driver.as_deref(),
                    local_path.as_ref().map(|p| p.as_ref().map(String::as_str)),
                )
                .await
            })
        })
        .await?;
    Ok(Json(dto::effective_settings(
        stored_driver.as_deref(),
        stored_path.as_deref(),
        std::env::var("MEDIA_STORAGE_DRIVER").ok().as_deref(),
        std::env::var("MEDIA_LOCAL_PATH").ok().as_deref(),
        &dto::public_base_url(),
        dto::max_bytes(),
    )))
}

/// Shared rename/move leg: normalize inside the write tx after
/// the existence check (Node order: 404 before 422).
async fn update_one(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    id: String,
    column: &'static str,
    normalize: fn(&str) -> Result<String, ApiError>,
    raw: String,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let out = state
        .write(&op, "media.write", |conn| {
            Box::pin(async move {
                if repo::detail(conn, &id).await?.is_none() {
                    return Err(not_found());
                }
                let next = normalize(&raw)?;
                repo::update_field(conn, &id, column, &next)
                    .await?
                    .ok_or_else(not_found)
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn rename(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let raw = body["originalFilename"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() <= 255)
        .ok_or_else(|| {
            ApiError(HttpError::validation(vec![
                "originalFilename must be longer than or equal to 1 characters".into(),
            ]))
        })?
        .to_string();
    update_one(
        state,
        ctx,
        id,
        "originalFilename",
        dto::normalize_filename,
        raw,
    )
    .await
}

pub async fn move_folder(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let raw = body["folder"]
        .as_str()
        .filter(|s| s.chars().count() <= 120)
        .ok_or_else(|| {
            ApiError(HttpError::validation(vec![
                "folder must be a string".into(),
            ]))
        })?
        .to_string();
    update_one(
        state,
        ctx,
        id,
        "folder",
        |raw| dto::normalize_folder(Some(raw)),
        raw,
    )
    .await
}

pub async fn tags(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let raw: Vec<String> = match body["tags"].as_array() {
        Some(items) if items.len() <= 10 => items
            .iter()
            .map(|v| v.as_str().map(str::to_string))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| {
                ApiError(HttpError::validation(vec![
                    "each value in tags must be a string".into(),
                ]))
            })?,
        _ => {
            return Err(ApiError(HttpError::validation(vec![
                "tags must be an array".into(),
            ])));
        }
    };
    let out = state
        .write(&op, "media.write", |conn| {
            Box::pin(async move {
                if repo::detail(conn, &id).await?.is_none() {
                    return Err(not_found());
                }
                let next = dto::normalize_tags(&raw)?;
                repo::update_tags(conn, &id, &next)
                    .await?
                    .ok_or_else(not_found)
            })
        })
        .await?;
    Ok(Json(out))
}

/// Resolve a storage key inside the local root (Node
/// LocalStorageDriver.resolvePath hardening). None = invalid key.
pub(crate) fn local_path(root: &str, key: &str) -> Option<std::path::PathBuf> {
    if key.is_empty()
        || key.contains('\0')
        || key.contains('\\')
        || key.starts_with('/')
        || key.split('/').any(|seg| seg == "..")
    {
        return None;
    }
    let root_abs = std::path::absolute(root).ok()?;
    let target = root_abs.join(key);
    if target == root_abs || target.starts_with(&root_abs) {
        Some(target)
    } else {
        None
    }
}

/// Delete: row first (tx), then object best-effort (Node order).
/// R2 driver is a Node stub that throws 503, caught + logged
/// after the row is gone — same outcome here, never faked.
pub async fn remove(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let deleted = state
        .write(&op, "media.write", |conn| {
            Box::pin(async move { repo::delete_row(conn, &id).await })
        })
        .await?;
    let Some((driver, object_key)) = deleted else {
        return Err(not_found());
    };
    if driver == "r2" {
        tracing::warn!(
            "Media object could not be deleted after row was removed: \
             R2 storage is not configured for this deployment."
        );
    } else {
        let settings = effective_settings(&state, None).await;
        let root = settings["localPath"].as_str().unwrap_or_default();
        match local_path(root, &object_key) {
            Some(path) => {
                if let Err(e) = tokio::fs::remove_file(&path).await
                    && e.kind() != std::io::ErrorKind::NotFound
                {
                    tracing::warn!(error = %e, "media object delete failed after row removal");
                }
            }
            None => {
                tracing::warn!("media object key invalid; object delete skipped");
            }
        }
    }
    Ok(Json(json!({ "deleted": true })))
}

/// Upload: honest 501 — multipart intake + verifyMediaBytes
/// (magic bytes, SVG sanitize, dimensions) + storage put seam
/// are not ported; no bytes are accepted or stored.
pub async fn upload_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported(
        "Media upload (multipart + verifyMediaBytes/SVG sanitize + storage put seam)",
    ))
}

/// From-URL import: honest 501 — SSRF-guarded fetch seam absent.
pub async fn from_url_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported(
        "Media import-from-url (SSRF-guarded fetch + upload seam)",
    ))
}
