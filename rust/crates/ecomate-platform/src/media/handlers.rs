//! Platform media handlers (Node media.controller.ts): reads
//! READ_ROLES, writes SUPERADMIN+BILLING, storage PUT SUPERADMIN
//! only. Upload (multipart + verifyMediaBytes/SVG-sanitize +
//! local storage put; R2 driver = Node stub 503) and from-url
//! (SSRF-guarded pinned-IP fetch, then the same upload gate)
//! implemented. Tenant-media proxy + public bytes in
//! handlers_tenant.rs.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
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

/// One parsed multipart file part.
struct FilePart {
    filename: String,
    mimetype: String,
    content: Vec<u8>,
}

/// Minimal multipart parser (axum multipart feature not in this
/// crate's deps; same in-order boundary split as ecomate-api
/// media upload). Returns the FIRST file part (Node req.file()).
fn first_file_part(content_type: &str, body: &[u8]) -> Option<FilePart> {
    let boundary = content_type
        .split(';')
        .map(str::trim)
        .find_map(|p| p.strip_prefix("boundary="))
        .map(|b| b.trim_matches('"').to_string())
        .filter(|b| !b.is_empty())?;
    let delim = format!("--{boundary}").into_bytes();
    let mut chunks: Vec<&[u8]> = Vec::new();
    let (mut start, mut i) = (0usize, 0usize);
    while i + delim.len() <= body.len() {
        if &body[i..i + delim.len()] == delim.as_slice() {
            chunks.push(&body[start..i]);
            i += delim.len();
            start = i;
        } else {
            i += 1;
        }
    }
    chunks.push(&body[start..]);
    for chunk in chunks {
        let chunk = chunk.strip_prefix(b"\r\n").unwrap_or(chunk);
        let chunk = chunk.strip_prefix(b"\n").unwrap_or(chunk);
        if chunk.starts_with(b"--") || chunk.is_empty() {
            continue;
        }
        let Some((pos, sep)) = chunk
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|p| (p, 4))
            .or_else(|| chunk.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2)))
        else {
            continue;
        };
        let (head, content) = (&chunk[..pos], &chunk[pos + sep..]);
        let head = String::from_utf8_lossy(head).to_string();
        let lower = head.to_ascii_lowercase();
        let param = |key: &str| -> Option<String> {
            let needle = format!("{key}=");
            let rest = &head[lower.find(&needle)? + needle.len()..];
            if let Some(q) = rest.strip_prefix('"') {
                Some(q[..q.find('"')?].to_string())
            } else {
                Some(
                    rest.split([';', '\r', '\n'])
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                )
            }
        };
        let Some(filename) = param("filename") else {
            continue;
        };
        let mimetype = lower
            .lines()
            .find_map(|l| l.trim().strip_prefix("content-type:"))
            .map(|v| v.trim().split(';').next().unwrap_or("").trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let content = content
            .strip_suffix(b"\r\n")
            .or_else(|| content.strip_suffix(b"\n"))
            .unwrap_or(content);
        return Some(FilePart {
            filename,
            mimetype,
            content: content.to_vec(),
        });
    }
    None
}

/// Shared upload pipeline (Node MediaService.upload): verify
/// bytes, normalize name/folder/tags, storage put OUTSIDE the
/// tx, insert row in the audit tx, delete object on insert
/// failure. R2 driver is the Node stub: 503, nothing stored.
#[allow(clippy::too_many_arguments)]
async fn store_upload(
    state: &PlatformState,
    op: &OperatorContext,
    bytes: &[u8],
    declared_mime: &str,
    filename_raw: &str,
    folder_raw: Option<&str>,
    tags_raw: &[String],
) -> Result<Value, ApiError> {
    let verified = dto::verify_media_bytes(bytes, declared_mime, dto::max_bytes())?;
    let filename = dto::normalize_filename(filename_raw)?;
    let folder = dto::normalize_folder(folder_raw)?;
    let tags = dto::normalize_tags(tags_raw)?;
    let mime = declared_mime.trim().to_ascii_lowercase();
    let settings = effective_settings(state, Some(op)).await;
    let driver = settings["driver"].as_str().unwrap_or("local").to_string();
    if driver == "r2" {
        return Err(ApiError(HttpError::new(
            503,
            "R2 storage is not configured for this deployment. Select the Local driver in Settings → Media, or configure R2 (see docs/saas/media-storage.md).",
        )));
    }
    let root = settings["localPath"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let key = dto::media_object_key(&filename);
    let Some(path) = local_path(&root, &key) else {
        return Err(bad(format!("Invalid storage key: '{key}'")));
    };
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| {
            tracing::warn!(error = %e, "media storage mkdir failed");
            ApiError(HttpError::internal())
        })?;
    }
    tokio::fs::write(&path, &verified.bytes)
        .await
        .map_err(|e| {
            tracing::warn!(error = %e, "media storage put failed");
            ApiError(HttpError::internal())
        })?;
    let checksum = dto::sha256_hex(&verified.bytes);
    let byte_size = verified.bytes.len() as i64;
    let (width, height) = (verified.width, verified.height);
    let id = crate::rowjson::new_id();
    let uploaded_by = op.id.clone();
    let inserted = state
        .write(op, "media.write", |conn| {
            let (id, key, driver, filename, mime, checksum, folder, tags, uploaded_by) = (
                id.clone(),
                key.clone(),
                driver.clone(),
                filename.clone(),
                mime.clone(),
                checksum.clone(),
                folder.clone(),
                tags.clone(),
                uploaded_by.clone(),
            );
            Box::pin(async move {
                repo::insert_asset(
                    conn,
                    &id,
                    &key,
                    &driver,
                    &filename,
                    &mime,
                    byte_size,
                    &checksum,
                    width,
                    height,
                    &folder,
                    &tags,
                    &uploaded_by,
                )
                .await
            })
        })
        .await;
    match inserted {
        Ok(view) => Ok(view),
        Err(e) => {
            // Node: driver.delete(key).catch(() => undefined).
            let _ = tokio::fs::remove_file(&path).await;
            Err(e)
        }
    }
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct UploadQuery {
    pub folder: Option<String>,
    pub tags: Option<String>,
}

/// POST /api/media (multipart, one file; folder/tags as query
/// params — Node MediaController.upload). 201.
pub async fn upload(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<UploadQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let Some(file) = first_file_part(content_type, &body) else {
        return Err(bad("No file was uploaded."));
    };
    let tags: Vec<String> = q
        .tags
        .as_deref()
        .map(|t| t.split(',').map(str::to_string).collect())
        .unwrap_or_default();
    let view = store_upload(
        &state,
        &op,
        &file.content,
        &file.mimetype,
        &file.filename,
        q.folder.as_deref(),
        &tags,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(view)))
}

/// SSRF-guarded public URL fetch (Node fetchMediaUrl): http(s)
/// only, no credentials, no localhost/.local/.internal/single-
/// label hosts, EVERY DNS answer public, redirect hops (max 3)
/// re-validated, streaming size cap. Stronger than Node: the
/// validated IP is PINNED via reqwest resolve(), closing the
/// DNS-rebinding TOCTOU Node accepts. Errors are Node's
/// BadRequest messages; the URL is never logged with secrets
/// (none are sent).
async fn fetch_media_url(
    value: &str,
    max_bytes: i64,
) -> Result<(Vec<u8>, String, String), ApiError> {
    let mut current = parse_public_media_url(value)?;
    for hop in 0..=3 {
        let host = current.host_str().unwrap_or_default().to_ascii_lowercase();
        let port = current
            .port_or_known_default()
            .unwrap_or(if current.scheme() == "https" { 443 } else { 80 });
        let ips = resolve_public(&host, port).await?;
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(20));
        // Pin the first validated IP for hostname hosts (IP
        // literals need no pinning — already validated).
        if host.parse::<std::net::IpAddr>().is_err()
            && let Some(ip) = ips.first()
        {
            builder = builder.resolve(&host, std::net::SocketAddr::new(*ip, port));
        }
        let client = builder.build().map_err(|_| {
            bad("Could not download that URL — check it is reachable and try again.")
        })?;
        let mut resp = client
            .get(current.clone())
            .header(
                "accept",
                "image/*,video/*,audio/*,application/pdf,*/*;q=0.1",
            )
            .send()
            .await
            .map_err(|_| {
                bad("Could not download that URL — check it is reachable and try again.")
            })?;
        let status = resp.status().as_u16();
        if (300..400).contains(&status) {
            let location = resp
                .headers()
                .get(axum::http::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let Some(location) = location.filter(|_| hop < 3) else {
                return Err(bad("That URL redirects too many times."));
            };
            let joined = current
                .join(&location)
                .map_err(|_| bad("That is not a valid URL."))?;
            current = parse_public_media_url(joined.as_str())?;
            continue;
        }
        if !(200..300).contains(&status) {
            return Err(bad(format!(
                "That URL answered HTTP {status} — nothing was imported."
            )));
        }
        if let Some(declared) = resp.content_length()
            && declared as i64 > max_bytes
        {
            return Err(bad(format!(
                "That file is larger than the media library maximum of {max_bytes} bytes."
            )));
        }
        let mime = resp
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if mime.is_empty() {
            return Err(bad(
                "That URL did not declare a file type — nothing was imported.",
            ));
        }
        let mut bytes: Vec<u8> = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| {
            bad("Could not download that URL — check it is reachable and try again.")
        })? {
            if bytes.len() as i64 + chunk.len() as i64 > max_bytes {
                return Err(bad(format!(
                    "That file is larger than the media library maximum of {max_bytes} bytes."
                )));
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err(bad("That URL returned an empty file."));
        }
        let filename = dto::filename_from_url(current.path(), &mime);
        return Ok((bytes, mime, filename));
    }
    Err(bad("That URL redirects too many times."))
}

/// Parse + host-shape check (Node parsePublicMediaUrl).
fn parse_public_media_url(value: &str) -> Result<reqwest::Url, ApiError> {
    let parsed = reqwest::Url::parse(value.trim()).map_err(|_| bad("That is not a valid URL."))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(bad("Only http:// or https:// URLs can be imported."));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(bad("URLs with embedded credentials cannot be imported."));
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let host_bare = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || (!host.contains('.') && !host.contains(':'))
    {
        return Err(bad("That host is not a public internet host."));
    }
    if let Ok(ip) = host_bare.parse::<std::net::IpAddr>()
        && dto::is_private_or_reserved_ip(ip)
    {
        return Err(bad("That host is not a public internet host."));
    }
    Ok(parsed)
}

/// Every DNS answer must be a public IP (Node
/// assertHostResolvesPublic). Returns the validated answers.
async fn resolve_public(host: &str, port: u16) -> Result<Vec<std::net::IpAddr>, ApiError> {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        if dto::is_private_or_reserved_ip(ip) {
            return Err(bad("That host is not a public internet host."));
        }
        return Ok(vec![ip]);
    }
    let answers: Vec<std::net::IpAddr> = tokio::net::lookup_host((bare, port))
        .await
        .map_err(|_| bad(format!("Could not resolve {bare}.")))?
        .map(|addr| addr.ip())
        .collect();
    if answers.is_empty() || answers.iter().any(|ip| dto::is_private_or_reserved_ip(*ip)) {
        return Err(bad("That host is not a public internet host."));
    }
    Ok(answers)
}

/// POST /api/media/from-url (Node importFromUrl): DTO gate,
/// SSRF-guarded fetch, optional exact-MIME restriction, then
/// the same upload pipeline. 201.
pub async fn from_url(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    // ImportMediaUrlDto validation.
    let mut errors: Vec<String> = Vec::new();
    let url = body["url"].as_str().unwrap_or_default();
    if !body["url"].is_string() {
        errors.push("url must be a string".into());
    } else if url.chars().count() > 2048 {
        errors.push("url must be shorter than or equal to 2048 characters".into());
    }
    if !body["folder"].is_null() {
        match body["folder"].as_str() {
            Some(f) if f.chars().count() <= 120 => {}
            Some(_) => errors.push("folder must be shorter than or equal to 120 characters".into()),
            None => errors.push("folder must be a string".into()),
        }
    }
    let string_array = |field: &str, errors: &mut Vec<String>| -> Vec<String> {
        match &body[field] {
            Value::Null => Vec::new(),
            Value::Array(items) => {
                let mut out = Vec::new();
                for item in items {
                    match item.as_str() {
                        Some(s) => out.push(s.to_string()),
                        None => errors.push(format!("each value in {field} must be a string")),
                    }
                }
                out
            }
            _ => {
                errors.push(format!("{field} must be an array"));
                Vec::new()
            }
        }
    };
    let tags = string_array("tags", &mut errors);
    let mimes = string_array("mimes", &mut errors);
    if !errors.is_empty() {
        return Err(ApiError(HttpError::validation(errors)));
    }
    let (bytes, mime, filename) = fetch_media_url(url, dto::max_bytes()).await?;
    let allowed: Vec<String> = mimes
        .iter()
        .map(|m| m.trim().to_ascii_lowercase())
        .filter(|m| !m.is_empty())
        .collect();
    if !allowed.is_empty() && !allowed.contains(&mime) {
        return Err(bad(format!(
            "That URL is {mime} — this spot accepts {} only.",
            allowed.join(", ")
        )));
    }
    let view = store_upload(
        &state,
        &op,
        &bytes,
        &mime,
        &filename,
        body["folder"].as_str(),
        &tags,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(view)))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod upload_handler_tests {
    use super::*;

    #[test]
    fn multipart_first_file() {
        let body = b"--b\r\nContent-Disposition: form-data; name=\"note\"\r\n\r\nhello\r\n--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n\x89PNG\r\n--b--\r\n";
        let file = first_file_part("multipart/form-data; boundary=b", body).unwrap();
        assert_eq!(file.filename, "a.png");
        assert_eq!(file.mimetype, "image/png");
        assert_eq!(file.content, b"\x89PNG");
        assert!(first_file_part("multipart/form-data; boundary=b", b"--b--").is_none());
    }

    #[test]
    fn ssrf_url_shapes() {
        assert!(parse_public_media_url("https://example.com/a.png").is_ok());
        assert!(parse_public_media_url("ftp://example.com/a.png").is_err());
        assert!(parse_public_media_url("https://user:pass@example.com/a.png").is_err());
        assert!(parse_public_media_url("http://localhost/a.png").is_err());
        assert!(parse_public_media_url("http://127.0.0.1/a.png").is_err());
        assert!(parse_public_media_url("http://[::1]/a.png").is_err());
        assert!(parse_public_media_url("http://intranet/a.png").is_err());
        assert!(parse_public_media_url("http://foo.local/a.png").is_err());
        assert!(parse_public_media_url("not a url").is_err());
    }
}
