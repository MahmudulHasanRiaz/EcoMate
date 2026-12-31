//! Wave 24: files delivery + media maintenance queue ops.
//! Node media-file.controller + storage resolveFileDelivery/
//! storage-keys canServeMediaFile/verifyLocalMediaSignature,
//! media.service reprocess/reprocessFailed, media-queue
//! backfill/backfillAvif/backfillMissingDerivatives/
//! recoverStuck/deleteDerivatives + queue-scans SQL +
//! derivatives manifest classification. Queue seam =
//! MediaDerivatives.schedule; absent + work to queue = honest
//! 501 BEFORE any mutation (never fake queued). dryRun counts
//! run fully without the seam. Storage seam = MediaStorage.
use super::dto::*;
use super::handlers::{MediaState, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use uuid::Uuid;

fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn rw() -> TxOptions {
    TxOptions::default()
}
fn body_json(body: &Bytes) -> Value {
    serde_json::from_slice(body).unwrap_or_else(|_| json!({}))
}
fn opt_num(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite())
}

// ---- GET /api/files ----
#[derive(Debug, Default, Deserialize)]
pub struct FilesQuery {
    pub key: Option<String>,
    pub exp: Option<String>,
    pub sig: Option<String>,
    /// Thumbnail width (EcoChat profile/gallery grid): only the
    /// allowlisted widths below generate a variant, so a client
    /// can never mint unbounded distinct cache entries / CPU.
    pub w: Option<String>,
}

/// Allowlisted thumbnail widths for `GET /api/files?w=`.
/// 320 covers a 3-across phone tile (~120dp x 2.6dpr); 640 a
/// 2-across / tablet tile; 160 list avatars.
fn thumb_width(raw: Option<&str>) -> Option<u32> {
    match raw?.trim() {
        "160" => Some(160),
        "320" => Some(320),
        "640" => Some(640),
        _ => None,
    }
}

/// Decode + downscale to `width` (never upscale) + JPEG q80.
/// Returns None on any decode/encode failure or when the source
/// is already at/below the width — caller serves the original,
/// so a thumbnail can never break delivery. CPU work: caller
/// runs it in spawn_blocking. Source pixel cap mirrors the
/// resize codec (25MP) so a crafted image cannot OOM the API.
fn make_thumbnail(bytes: &[u8], width: u32) -> Option<Vec<u8>> {
    use std::io::Cursor;
    let reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let (src_w, src_h) = reader.into_dimensions().ok()?;
    if src_w <= width || u64::from(src_w) * u64::from(src_h) > 25_000_000 {
        return None;
    }
    let img = image::load_from_memory(bytes).ok()?;
    let thumb = img.thumbnail(width, width * 4);
    let mut out = Cursor::new(Vec::new());
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 80);
    thumb.to_rgb8().write_with_encoder(encoder).ok()?;
    Some(out.into_inner())
}

/// Strong ETag over the exact response bytes (quoted sha256 hex,
/// same shape as the resize endpoint).
fn etag_for(bytes: &[u8]) -> String {
    use sha2::Digest;
    let digest = Sha256::digest(bytes);
    format!(
        "\"{}\"",
        digest
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}
fn is_uuid(s: &str) -> bool {
    Uuid::parse_str(s).is_ok()
}
enum Parsed {
    NewTenant { tenant: String, category: String },
    NewPlatform,
    Legacy,
}
fn parse_key(key: &str) -> Option<Parsed> {
    if key.is_empty() || key.contains('\0') || key.contains('\\') {
        return None;
    }
    let parts: Vec<&str> = key.split('/').filter(|p| !p.is_empty()).collect();
    if parts.is_empty() || parts.iter().any(|p| matches!(*p, "." | "..")) {
        return None;
    }
    if parts[0] == "tenants" && parts.len() >= 3 {
        if !is_uuid(parts[1]) {
            return None;
        }
        return Some(Parsed::NewTenant {
            tenant: parts[1].into(),
            category: parts[2].into(),
        });
    }
    if parts[0] == "platform" && parts.len() >= 2 {
        return Some(Parsed::NewPlatform);
    }
    Some(Parsed::Legacy)
}
fn verify_signature(key: &str, exp: &str, sig: &str) -> bool {
    let secret = [
        "STORAGE_SIGNING_SECRET",
        "BACKUP_DOWNLOAD_SECRET",
        "JWT_SECRET",
    ]
    .iter()
    .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
    .unwrap_or_default();
    if secret.is_empty() || sig.is_empty() || exp.is_empty() {
        return false;
    }
    let Ok(exp_num) = exp.parse::<f64>() else {
        return false;
    };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    if !exp_num.is_finite() || exp_num * 1000.0 <= now_ms {
        return false;
    }
    // Node HMAC over `${key}\n${expNum}` (JS number stringify).
    let exp_str = if exp_num.fract() == 0.0 {
        format!("{}", exp_num as i64)
    } else {
        format!("{exp_num}")
    };
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(format!("{key}\n{exp_str}").as_bytes());
    let expected = mac.finalize().into_bytes();
    let supplied: Option<Vec<u8>> = (0..sig.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(sig.get(i..i + 2)?, 16).ok())
        .collect();
    match supplied {
        Some(s) if s.len() == expected.len() => {
            // constant-time compare
            s.iter()
                .zip(expected.iter())
                .fold(0u8, |a, (x, y)| a | (x ^ y))
                == 0
        }
        _ => false,
    }
}
fn mime_for_key(key: &str) -> &'static str {
    let ext = key.rsplit('.').next().unwrap_or("").to_lowercase();
    if !key.contains('.') {
        return "application/octet-stream";
    }
    match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "bmp" => "image/bmp",
        "tiff" => "image/tiff",
        "webm" => "video/webm",
        "avi" => "video/x-msvideo",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "amr" => "audio/amr",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "html" => "text/html",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        _ => "application/octet-stream",
    }
}
pub async fn files(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<FilesQuery>,
) -> Result<Response, ApiError> {
    let Some(key) = q.key.filter(|k| !k.is_empty()) else {
        return Err(ApiError::bad("key is required"));
    };
    // assertSafeStorageKey (Node 500).
    if key.contains('\0')
        || key.contains('\\')
        || key.starts_with('/')
        || key
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err(ApiError(HttpError::new(500, "Unsafe media storage key")));
    }
    let signature_valid = match (&q.exp, &q.sig) {
        (Some(exp), Some(sig)) if !exp.is_empty() && !sig.is_empty() => {
            verify_signature(&key, exp, sig)
        }
        _ => false,
    };
    let parsed = parse_key(&key);
    // canServeMediaFile exactly as resolveFileDelivery calls it
    // (no staff fields passed: sensitive = signature only).
    let can_serve = match &parsed {
        None => false,
        Some(_) if signature_valid => true,
        Some(Parsed::NewPlatform) => true,
        Some(Parsed::NewTenant { category, .. }) => {
            !["courier-settlement", "cvs", "backups"].contains(&category.as_str())
        }
        Some(Parsed::Legacy) => {
            std::env::var("STORAGE_LEGACY_PUBLIC_UPLOADS").is_ok_and(|v| v == "true")
        }
    };
    if !can_serve {
        return Err(ApiError::not_found("File not found"));
    }
    let Some(storage) = &s.storage else {
        return Err(ApiError::not_impl(
            "file delivery needs the object-storage seam (MediaStorage get/presign)",
        ));
    };
    let owner = match &parsed {
        Some(Parsed::NewTenant { tenant, .. }) => Uuid::parse_str(tenant).unwrap_or(Uuid::nil()),
        _ => ctx
            .as_ref()
            .and_then(|Extension(c)| c.tenant_id.parse().ok())
            .unwrap_or(Uuid::nil()),
    };
    let bytes = storage
        .get(owner, &key)
        .await
        .map_err(|_| ApiError::not_found("File not found"))?;
    let content_type = match mime_for_key(&key) {
        // Legacy extensionless voice keys: Meta rejects
        // octet-stream even when provider path ends .m4a.
        "application/octet-stream" if key.contains("/inbox/voice/") => "audio/mp4",
        other => other,
    };
    // Thumbnail variant (EcoChat profile/gallery): a 3-across
    // tile must never download/decode the full camera photo
    // (multi-MB, 12MP) — `?w=320` serves a ~tens-of-KB JPEG.
    // Only raster images we can decode; anything else (video,
    // voice, pdf, svg, decode failure, already-small) falls
    // through to the original bytes unchanged.
    let (bytes, content_type): (Vec<u8>, &str) = match thumb_width(q.w.as_deref()) {
        Some(width)
            if matches!(
                content_type,
                "image/jpeg" | "image/png" | "image/webp" | "image/gif"
            ) =>
        {
            let made = tokio::task::spawn_blocking(move || {
                let thumb = make_thumbnail(&bytes, width);
                (bytes, thumb)
            })
            .await
            .ok();
            match made {
                Some((_, Some(thumb))) => (thumb, "image/jpeg"),
                Some((original, None)) => (original, content_type),
                // Blocking task itself failed: original is lost
                // with it, so this is a 404-shaped miss, never a
                // silently wrong body. (JoinError = panic in the
                // codec, which the pixel cap makes unreachable
                // for well-formed inputs.)
                None => return Err(ApiError::not_found("File not found")),
            }
        }
        _ => (bytes, content_type),
    };
    // Keys are unguessable and content at a key is never mutated
    // in place (rename/replace mint a new key), so the response
    // is immutable: a year of private (device/browser) cache +
    // ETag revalidation instead of the old 15-minute expiry that
    // re-downloaded every chat photo on each profile open.
    // `private` keeps shared/CDN caches from storing tenant media.
    let etag = etag_for(&bytes);
    let if_none = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if ecomate_domain::media::is_not_modified(if_none, &etag) {
        return Ok((
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, etag.as_str()),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable",
                ),
            ],
        )
            .into_response());
    }
    // Single-range support: Accept-Ranges was advertised but
    // Range ignored, so Meta's media fetcher range-probing a
    // voice URL got a full 200 with no Content-Range. Honour
    // bytes=start-end / start- / -suffix with 206; an
    // unsatisfiable range is 416, never a silent full body.
    let total = bytes.len();
    let range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| parse_single_range(raw, total));
    if let Some(range) = range {
        let Some((start, end)) = range else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [
                    (header::CONTENT_RANGE, format!("bytes */{total}")),
                    (header::ACCEPT_RANGES, "bytes".to_string()),
                ],
            )
                .into_response());
        };
        let slice = bytes[start..=end].to_vec();
        let content_length = slice.len().to_string();
        let content_range = format!("bytes {start}-{end}/{total}");
        return Ok((
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, content_type),
                (header::CONTENT_LENGTH, content_length.as_str()),
                (header::CONTENT_RANGE, content_range.as_str()),
                (header::ETAG, etag.as_str()),
                (header::ACCEPT_RANGES, "bytes"),
                (header::CONTENT_SECURITY_POLICY, "sandbox"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (
                    axum::http::HeaderName::from_static("cross-origin-resource-policy"),
                    "cross-origin",
                ),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable",
                ),
            ],
            slice,
        )
            .into_response());
    }
    let content_length = bytes.len().to_string();
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_LENGTH, content_length.as_str()),
            (header::ETAG, etag.as_str()),
            (header::ACCEPT_RANGES, "bytes"),
            (header::CONTENT_SECURITY_POLICY, "sandbox"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (
                axum::http::HeaderName::from_static("cross-origin-resource-policy"),
                "cross-origin",
            ),
            (
                header::CACHE_CONTROL,
                "private, max-age=31536000, immutable",
            ),
        ],
        bytes,
    )
        .into_response())
}

/// Parse one `Range: bytes=...` spec against `total`.
/// Outer None = not a bytes range we honour (ignore, serve
/// 200); inner None = well-formed but unsatisfiable (416).
fn parse_single_range(raw: &str, total: usize) -> Option<Option<(usize, usize)>> {
    let spec = raw.trim().strip_prefix("bytes=")?.trim();
    if spec.contains(',') || total == 0 {
        // Multi-range: not honoured (200 full body is legal);
        // empty body has no satisfiable range either way.
        return if total == 0 && !spec.contains(',') {
            Some(None)
        } else {
            None
        };
    }
    let (start_raw, end_raw) = spec.split_once('-')?;
    if start_raw.is_empty() {
        // Suffix: last N bytes.
        let suffix: usize = end_raw.trim().parse().ok()?;
        if suffix == 0 {
            return Some(None);
        }
        let start = total.saturating_sub(suffix);
        return Some(Some((start, total - 1)));
    }
    let start: usize = start_raw.trim().parse().ok()?;
    if start >= total {
        return Some(None);
    }
    let end = if end_raw.trim().is_empty() {
        total - 1
    } else {
        let end: usize = end_raw.trim().parse().ok()?;
        if end < start {
            return Some(None);
        }
        end.min(total - 1)
    };
    Some(Some((start, end)))
}

// ---- queue maintenance ----
async fn schedule_all(s: &MediaState, t: Uuid, ids: &[String]) -> Result<(), ApiError> {
    if ids.is_empty() {
        return Ok(());
    }
    let Some(queue) = &s.derivatives else {
        return Err(ApiError::not_impl(
            "media processing needs the media-queue seam (MediaDerivatives schedule)",
        ));
    };
    for id in ids {
        queue
            .schedule(t, id)
            .await
            .map_err(|_| ApiError(HttpError::internal()))?;
    }
    Ok(())
}
fn require_queue(s: &MediaState) -> Result<(), ApiError> {
    if s.derivatives.is_none() {
        return Err(ApiError::not_impl(
            "media processing needs the media-queue seam (MediaDerivatives schedule)",
        ));
    }
    Ok(())
}
/// deleteDerivatives: storage-delete manifest keys, best-effort
/// per key (Node warn-and-continue). No storage seam = keys
/// cannot be deleted; named in coverage, row reset still exact.
async fn delete_derivatives(s: &MediaState, t: Uuid, manifest: &Value) {
    let Some(obj) = manifest.as_object() else {
        return;
    };
    let Some(storage) = &s.storage else {
        return;
    };
    // R2 public base setting (legacy manifest URLs).
    let r2_base: Option<String> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"SELECT value FROM "SystemSetting"
                   WHERE tenant_id = $1::uuid AND key = 'storage_r2_public_url' LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| format!("{}/", x.0.trim_end_matches('/'))))
        })
    })
    .await
    .ok()
    .flatten();
    for url in obj.values().filter_map(Value::as_str) {
        let key = if let Some(pos) = url.find("/api/files?key=") {
            let raw = &url[pos + "/api/files?key=".len()..];
            let raw = raw.split('&').next().unwrap_or("");
            percent_decode(raw)
        } else if let Some(rest) = url.strip_prefix("/uploads/") {
            Some(rest.to_string())
        } else if let Some(base) = &r2_base {
            url.strip_prefix(base.as_str()).map(str::to_string)
        } else {
            None
        };
        if let Some(key) = key.filter(|k| !k.is_empty()) {
            let _ = storage.delete(t, &key).await;
        }
    }
}
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            out.push(u8::from_str_radix(s.get(i + 1..i + 3)?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
async fn reset_rows(s: &MediaState, t: Uuid, ids: Vec<String>) -> Result<(), ApiError> {
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "Media" SET "processingStatus" = 'UPLOADED',
                     "processingError" = NULL, "derivativeManifest" = NULL,
                     "blurUrl" = NULL, "updatedAt" = now()
                   WHERE tenant_id = $1::uuid AND id = ANY($2::text[])"#,
            )
            .bind(t)
            .bind(&ids)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}
pub async fn reprocess(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let lookup_id = id.clone();
    let row: Option<(Value,)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = sqlx::query_as(
                r#"SELECT COALESCE("derivativeManifest", 'null'::jsonb) FROM "Media"
                   WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&lookup_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    let Some((manifest,)) = row else {
        return Err(ApiError::not_found("Media not found"));
    };
    require_queue(&s)?;
    reset_rows(&s, t, vec![id.clone()]).await?;
    delete_derivatives(&s, t, &manifest).await;
    schedule_all(&s, t, &[id]).await?;
    // Node returns void -> Nest serialises empty; shape kept JSON.
    Ok(Json(json!({})))
}
pub async fn reprocess_failed(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    body: Bytes,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let batch = opt_num(&body_json(&body), "batchSize").unwrap_or(50.0);
    let take = batch.max(0.0) as i64;
    let rows: Vec<(String, Value)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = sqlx::query_as(
                r#"SELECT id, COALESCE("derivativeManifest", 'null'::jsonb) FROM "Media"
                   WHERE tenant_id = $1::uuid AND "processingStatus"::text = 'FAILED'
                   ORDER BY id ASC LIMIT $2"#,
            )
            .bind(t)
            .bind(take)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    if !rows.is_empty() {
        require_queue(&s)?;
    }
    let ids: Vec<String> = rows.iter().map(|r| r.0.clone()).collect();
    if !ids.is_empty() {
        reset_rows(&s, t, ids.clone()).await?;
        for (_, manifest) in &rows {
            delete_derivatives(&s, t, manifest).await;
        }
        schedule_all(&s, t, &ids).await?;
    }
    Ok(Json(json!({"queued": ids.len()})))
}
async fn page_ids(
    s: &MediaState,
    t: Uuid,
    status: &str,
    cursor: Option<&str>,
    take: i64,
) -> Result<Vec<(String, Value)>, ApiError> {
    let status = status.to_string();
    let cursor = cursor.map(str::to_string);
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String, Value)> = sqlx::query_as(
                r#"SELECT id, COALESCE("derivativeManifest", 'null'::jsonb) FROM "Media"
                   WHERE tenant_id = $1::uuid AND "processingStatus"::text = $2
                     AND ($3::text IS NULL OR id > $3)
                     AND ($2 <> 'READY' OR "mimeType" LIKE 'image/%')
                   ORDER BY id ASC LIMIT $4"#,
            )
            .bind(t)
            .bind(&status)
            .bind(&cursor)
            .bind(take)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await
}
fn batch_params(body: &Value) -> (i64, i64, bool) {
    let batch = opt_num(body, "batchSize").unwrap_or(50.0).clamp(0.0, 100.0) as i64;
    let max = opt_num(body, "max").unwrap_or(10_000.0).max(0.0) as i64;
    (batch, max, body["dryRun"].as_bool() == Some(true))
}
pub async fn backfill(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    body: Bytes,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (batch, max, _) = batch_params(&body_json(&body));
    // Collect first (seam check before queueing any), Node pages.
    let mut ids: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    while (ids.len() as i64) < max {
        let page = page_ids(&s, t, "UPLOADED", cursor.as_deref(), batch).await?;
        if page.is_empty() {
            break;
        }
        cursor = page.last().map(|r| r.0.clone());
        let remaining = (max - ids.len() as i64) as usize;
        let take = remaining.min(page.len());
        ids.extend(page.iter().take(take).map(|r| r.0.clone()));
        if take < page.len() {
            break;
        }
    }
    schedule_all(&s, t, &ids).await?;
    Ok(Json(json!({"queued": ids.len()})))
}
fn has_usable(m: &Value) -> bool {
    m["small"].is_string() || m["large"].is_string()
}
fn missing_avif(m: &Value) -> bool {
    has_usable(m) && !m["small_avif"].is_string() && !m["large_avif"].is_string()
}
async fn backfill_ready(
    s: MediaState,
    ctx: Option<Extension<TenantContext>>,
    body: Bytes,
    avif: bool,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (batch, max, dry) = batch_params(&body_json(&body));
    let (mut scanned, mut missing) = (0usize, 0usize);
    let mut to_queue: Vec<String> = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = page_ids(&s, t, "READY", cursor.as_deref(), batch).await?;
        if page.is_empty() {
            break;
        }
        scanned += page.len();
        cursor = page.last().map(|r| r.0.clone());
        for (id, manifest) in &page {
            let hit = if avif {
                missing_avif(manifest)
            } else {
                !has_usable(manifest)
            };
            if !hit {
                continue;
            }
            missing += 1;
            if !dry && (to_queue.len() as i64) < max {
                to_queue.push(id.clone());
            }
        }
        if !dry && to_queue.len() as i64 >= max {
            break;
        }
        if batch == 0 {
            break;
        }
    }
    schedule_all(&s, t, &to_queue).await?;
    Ok(Json(
        json!({"queued": to_queue.len(), "scanned": scanned, "missing": missing}),
    ))
}
pub async fn backfill_avif(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    body: Bytes,
) -> HandlerResult {
    backfill_ready(s, ctx, body, true).await
}
pub async fn backfill_derivatives(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    body: Bytes,
) -> HandlerResult {
    backfill_ready(s, ctx, body, false).await
}
pub async fn recover_stuck(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    body: Bytes,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let since = opt_num(&body_json(&body), "sinceMinutes").unwrap_or(5.0);
    let cutoff_secs = (since * 60.0) as i64;
    let ids: Vec<String> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Media" WHERE tenant_id = $1::uuid
                     AND "processingStatus"::text IN ('UPLOADED', 'PROCESSING')
                     AND "updatedAt" < (now() AT TIME ZONE 'UTC')
                         - ($2::bigint * interval '1 second')
                   ORDER BY id ASC LIMIT 200"#,
            )
            .bind(t)
            .bind(cutoff_secs)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.into_iter().map(|x| x.0).collect())
        })
    })
    .await?;
    schedule_all(&s, t, &ids).await?;
    Ok(Json(json!({"recovered": ids.len()})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manifest_classes() {
        assert!(has_usable(&json!({"small": "x"})));
        assert!(!has_usable(&Value::Null));
        assert!(missing_avif(&json!({"large": "x"})));
        assert!(!missing_avif(&json!({"large": "x", "large_avif": "y"})));
        assert!(!missing_avif(&json!({})));
    }
    #[test]
    fn thumb_width_allowlist() {
        assert_eq!(thumb_width(Some("320")), Some(320));
        assert_eq!(thumb_width(Some(" 640 ")), Some(640));
        assert_eq!(thumb_width(Some("321")), None);
        assert_eq!(thumb_width(Some("8192")), None);
        assert_eq!(thumb_width(None), None);
    }
    #[test]
    fn thumbnail_shrinks_a_large_jpeg() {
        // 1200x900 noisy JPEG (photo-like, not a flat fill that
        // would compress to nothing either way).
        let img = image::RgbImage::from_fn(1200, 900, |x, y| {
            image::Rgb([
                ((x * 31 + y * 17) % 251) as u8,
                ((x * 13 + y * 29) % 241) as u8,
                ((x * 7 + y * 41) % 239) as u8,
            ])
        });
        let mut source = std::io::Cursor::new(Vec::new());
        let encoded =
            image::DynamicImage::ImageRgb8(img).write_to(&mut source, image::ImageFormat::Jpeg);
        assert!(encoded.is_ok(), "encode source: {encoded:?}");
        let source = source.into_inner();
        let thumb = make_thumbnail(&source, 320).unwrap_or_default();
        assert!(!thumb.is_empty(), "thumbnail must be generated");
        assert!(
            thumb.len() * 4 < source.len(),
            "thumb {}B must be far below source {}B",
            thumb.len(),
            source.len()
        );
        let dims = image::ImageReader::new(std::io::Cursor::new(&thumb))
            .with_guessed_format()
            .ok()
            .and_then(|reader| reader.into_dimensions().ok())
            .unwrap_or((0, 0));
        assert_eq!(dims.0, 320);
        // Never upscale / never fake: small source -> None.
        assert!(make_thumbnail(&thumb, 640).is_none());
        assert!(make_thumbnail(b"not an image", 320).is_none());
    }
    #[test]
    fn etag_is_quoted_and_stable() {
        let a = etag_for(b"abc");
        assert_eq!(a, etag_for(b"abc"));
        assert_ne!(a, etag_for(b"abd"));
        assert!(a.starts_with('"') && a.ends_with('"') && a.len() == 66);
    }
    #[test]
    fn single_range_parse() {
        // Meta voice probe shape.
        assert_eq!(parse_single_range("bytes=0-0", 100), Some(Some((0, 0))));
        assert_eq!(parse_single_range("bytes=0-", 100), Some(Some((0, 99))));
        assert_eq!(
            parse_single_range("bytes=90-999", 100),
            Some(Some((90, 99)))
        );
        assert_eq!(parse_single_range("bytes=-10", 100), Some(Some((90, 99))));
        assert_eq!(parse_single_range("bytes=100-", 100), Some(None));
        assert_eq!(parse_single_range("bytes=50-40", 100), Some(None));
        assert_eq!(parse_single_range("bytes=-0", 100), Some(None));
        // Not honoured -> caller serves the full 200 body.
        assert_eq!(parse_single_range("items=0-1", 100), None);
        assert_eq!(parse_single_range("bytes=0-1,5-6", 100), None);
        assert_eq!(parse_single_range("garbage", 100), None);
    }
    #[test]
    fn key_parse() {
        assert!(matches!(
            parse_key("platform/branding/a.png"),
            Some(Parsed::NewPlatform)
        ));
        assert!(matches!(parse_key("flat.png"), Some(Parsed::Legacy)));
        assert!(parse_key("tenants/not-a-uuid/products/a.png").is_none());
    }
}
