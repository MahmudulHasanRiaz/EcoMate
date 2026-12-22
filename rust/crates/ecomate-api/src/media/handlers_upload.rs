//! Wave 18: media upload ingest (Node upload.controller +
//! media.service ingestFromMulter + storage.service upload /
//! storage-keys categorize, main evidence 2026-12-22).
//! Multipart parsed in-order (folder field before files, Node
//! bulk semantics); bytes verified by domain magic-byte gate;
//! sha256 dedup returns existing row; storage put via seam;
//! derivatives scheduled via seam (absent = logged, Node
//! mediaQueue.schedule failure is non-fatal too).
use super::dto::*;
use super::handlers::{BoxFut, MediaState, tenant as tenant_ctx};
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, State};
use axum::http::HeaderMap;
use ecomate_db::{DbPool, TxOptions, with_tenant};
use ecomate_domain::media::{normalize_folder, validate_bulk_count, validate_upload};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

/// Derivatives scheduling seam (Node MediaQueueService.schedule).
pub trait MediaDerivatives: Send + Sync {
    fn schedule<'a>(&'a self, tenant: Uuid, media_id: &'a str) -> BoxFut<'a, Result<(), String>>;
}

pub(super) struct Part {
    pub name: String,
    pub filename: Option<String>,
    pub mimetype: String,
    pub content: Vec<u8>,
}

/// In-order multipart parser (no nested/RFC5987 — named gap,
/// same as import parser). Text fields: filename None.
pub(super) fn parse_parts(content_type: &str, body: &[u8]) -> Vec<Part> {
    let Some(boundary) = content_type
        .split(';')
        .map(str::trim)
        .find_map(|p| p.strip_prefix("boundary="))
        .map(|b| b.trim_matches('"').to_string())
        .filter(|b| !b.is_empty())
    else {
        return Vec::new();
    };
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
    let mut out = Vec::new();
    for chunk in chunks {
        let chunk = chunk.strip_prefix(b"\r\n").unwrap_or(chunk);
        let chunk = chunk.strip_prefix(b"\n").unwrap_or(chunk);
        if chunk.starts_with(b"--") || chunk.is_empty() {
            continue;
        }
        let Some(pos) = chunk
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|p| (p, 4))
            .or_else(|| chunk.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2)))
        else {
            continue;
        };
        let (head, content) = (&chunk[..pos.0], &chunk[pos.0 + pos.1..]);
        let head = String::from_utf8_lossy(head).to_string();
        let lower = head.to_lowercase();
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
        let Some(name) = param("name") else { continue };
        let mimetype = lower
            .lines()
            .find_map(|l| l.trim().strip_prefix("content-type:"))
            .map(|v| v.trim().split(';').next().unwrap_or("").trim().to_string())
            .unwrap_or_default();
        let content = content
            .strip_suffix(b"\r\n")
            .or_else(|| content.strip_suffix(b"\n"))
            .unwrap_or(content);
        out.push(Part {
            name,
            filename: param("filename"),
            mimetype,
            content: content.to_vec(),
        });
    }
    out
}

fn mime_ext(mime: &str) -> &'static str {
    // Node MIME_EXT_MAP (storage.service) — extension ALWAYS from
    // validated MIME, never client filename.
    match mime {
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/svg+xml" => ".svg",
        "image/avif" => ".avif",
        "image/heic" => ".heic",
        "image/heif" => ".heif",
        "image/bmp" => ".bmp",
        "image/tiff" => ".tiff",
        "video/webm" => ".webm",
        "video/x-msvideo" => ".avi",
        "video/quicktime" => ".mov",
        "video/x-matroska" => ".mkv",
        "video/mp4" => ".mp4",
        "audio/mpeg" => ".mp3",
        _ => "",
    }
}

const CATEGORIES: [&str; 12] = [
    "products",
    "branding",
    "inbox",
    "orders",
    "customers",
    "categories",
    "combos",
    "media",
    "courier-settlement",
    "derivatives",
    "cvs",
    "backups",
];

/// Node categorizeStorageKey tenant branch + refineInboxFolder.
pub(super) fn storage_key(tenant: Uuid, folder: &str, mimetype: &str, leaf: &str) -> String {
    let folder = if folder == "inbox" {
        if mimetype.starts_with("audio/") {
            "inbox/voice"
        } else {
            "inbox/images"
        }
    } else {
        folder
    };
    let rest = if folder.is_empty() {
        leaf.to_string()
    } else {
        format!("{folder}/{leaf}")
    };
    let first = rest.split('/').next().unwrap_or("");
    if CATEGORIES.contains(&first) {
        format!("tenants/{tenant}/{rest}")
    } else {
        format!("tenants/{tenant}/media/{rest}")
    }
}

/// Node resolveFilename leaf sanitise.
fn sanitise_leaf(desired: &str, ext: &str) -> String {
    let leaf = desired.rsplit('/').next().unwrap_or(desired);
    let base = leaf.strip_suffix(ext).unwrap_or(leaf);
    let mut clean: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "_. -".contains(*c))
        .collect::<String>()
        .trim()
        .chars()
        .take(100)
        .collect();
    while clean.contains("  ") {
        clean = clean.replace("  ", " ");
    }
    let clean = clean.replace(' ', "-");
    let mut out = String::new();
    let mut last_dash = false;
    for c in clean.chars() {
        if c == '-' {
            if last_dash {
                continue;
            }
            last_dash = true;
        } else {
            last_dash = false;
        }
        out.push(c);
    }
    if out.is_empty() {
        "file".to_string()
    } else {
        out
    }
}

fn file_url(key: &str) -> String {
    // Node buildFileUrl: /api/files?key=<encodeURIComponent>
    let mut enc = String::new();
    for b in key.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                enc.push(b as char)
            }
            _ => enc.push_str(&format!("%{b:02X}")),
        }
    }
    format!("/api/files?key={enc}")
}

pub(super) struct IngestOpts {
    pub(super) filename: Option<String>,
    pub(super) alt: Option<String>,
    pub(super) uploaded_by: Option<String>,
    pub(super) folder: String,
}

pub(super) async fn ingest(
    s: &MediaState,
    t: Uuid,
    part: &Part,
    opts: &IngestOpts,
) -> Result<Value, ApiError> {
    // Controller gate order: mime family, size, magic bytes.
    validate_upload(&part.content, &part.mimetype).map_err(|e| ApiError::bad(e.to_string()))?;
    let hash: String = Sha256::digest(&part.content)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    // Dedup: existing row by hash returns as-is (Node findByHash).
    let existing: Option<(String, String, String, i64, String)> =
        with_tenant(&s.db, t, TxOptions::default(), |conn| {
            let hash = hash.clone();
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, url, filename, size, "mimeType" FROM "Media"
                       WHERE tenant_id = $1::uuid AND hash = $2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&hash)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r)
            })
        })
        .await?;
    if let Some((id, url, filename, size, mime)) = existing {
        return Ok(json!({"id": id, "url": url, "filename": filename,
            "size": size, "mimeType": mime}));
    }
    let storage = s
        .storage
        .as_ref()
        .ok_or_else(|| ApiError::not_impl("media upload needs storage seam (wave 18)"))?;
    let ext = mime_ext(&part.mimetype);
    let leaf = match opts
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|f| !f.is_empty())
    {
        Some(name) => format!("{}{ext}", sanitise_leaf(name, ext)),
        None => format!("{}{ext}", Uuid::new_v4()),
    };
    // Collision suffix loop (Node resolveFilename), scoped tenant.
    let mut key = storage_key(t, &opts.folder, &part.mimetype, &leaf);
    if opts.filename.is_some() {
        let stem = leaf.strip_suffix(ext).unwrap_or(&leaf).to_string();
        let mut counter = 1;
        loop {
            let k = key.clone();
            let taken: Option<(String,)> = with_tenant(&s.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT id FROM "Media" WHERE tenant_id = $1::uuid
                               AND filename = $2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(&k)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(r)
                })
            })
            .await?;
            if taken.is_none() {
                break;
            }
            key = storage_key(
                t,
                &opts.folder,
                &part.mimetype,
                &format!("{stem}-{counter}{ext}"),
            );
            counter += 1;
        }
    }
    storage
        .put(t, &key, part.content.clone(), &part.mimetype)
        .await
        .map_err(|e| ApiError::bad(format!("Upload failed: {e}")))?;
    let url = file_url(&key);
    let id = Uuid::new_v4().to_string();
    let size = part.content.len() as i64;
    let (id2, key2, url2, mime2, hash2, alt, by, folder) = (
        id.clone(),
        key.clone(),
        url.clone(),
        part.mimetype.clone(),
        hash,
        opts.alt.clone(),
        opts.uploaded_by.clone(),
        opts.folder.clone(),
    );
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "Media" (tenant_id, id, filename, url, "mimeType",
                     size, hash, alt, "uploadedBy", folder, "createdAt", "updatedAt")
                   VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now())"#,
            )
            .bind(t)
            .bind(&id2)
            .bind(&key2)
            .bind(&url2)
            .bind(&mime2)
            .bind(size)
            .bind(&hash2)
            .bind(&alt)
            .bind(&by)
            .bind(&folder)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    // Derivatives: Node schedule failure logs, never fails upload.
    match &s.derivatives {
        Some(d) => {
            if let Err(e) = d.schedule(t, &id).await {
                tracing::error!(error = %e, media_id = %id, "Failed to queue media processing");
            }
        }
        None => tracing::warn!(media_id = %id, "derivatives seam unwired; processing not queued"),
    }
    Ok(json!({"id": id, "url": url, "filename": key,
        "size": size, "mimeType": part.mimetype}))
}

fn field(parts: &[Part], name: &str) -> Option<String> {
    parts
        .iter()
        .find(|p| p.name == name && p.filename.is_none())
        .map(|p| String::from_utf8_lossy(&p.content).to_string())
}

fn content_type(headers: &HeaderMap) -> String {
    headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

/// POST /api/upload/image (Node uploadImage).
pub async fn upload_image(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let t = tenant_ctx(&ctx)?;
    let parts = parse_parts(&content_type(&headers), &body);
    let file = parts
        .iter()
        .find(|p| p.filename.is_some())
        .ok_or_else(|| ApiError::bad("No file uploaded"))?;
    let folder = normalize_folder(field(&parts, "folder").as_deref())
        .map_err(|e| ApiError::bad(e.to_string()))?;
    let out = ingest(
        &s,
        t,
        file,
        &IngestOpts {
            filename: field(&parts, "filename"),
            alt: field(&parts, "alt"),
            uploaded_by: user.map(|Extension(u)| u.user_id),
            folder,
        },
    )
    .await?;
    Ok(Json(out))
}

/// POST /api/upload/images (Node uploadImages): per-file results,
/// folder field applies from where it appears in the stream.
pub async fn upload_images(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let t = tenant_ctx(&ctx)?;
    let parts = parse_parts(&content_type(&headers), &body);
    let uploaded_by = user.map(|Extension(u)| u.user_id);
    let mut folder: Option<String> = None;
    let mut count = 0usize;
    let mut results: Vec<Value> = Vec::new();
    for part in &parts {
        if part.filename.is_none() {
            if part.name == "folder" {
                folder = Some(String::from_utf8_lossy(&part.content).to_string());
            }
            continue;
        }
        count += 1;
        let originalname = part.filename.clone().unwrap_or_default();
        if validate_bulk_count(count).is_err() {
            results.push(json!({"ok": false, "originalname": originalname,
                "error": "Too many files uploaded"}));
            continue;
        }
        let attempt = async {
            let folder =
                normalize_folder(folder.as_deref()).map_err(|e| ApiError::bad(e.to_string()))?;
            ingest(
                &s,
                t,
                part,
                &IngestOpts {
                    filename: None,
                    alt: None,
                    uploaded_by: uploaded_by.clone(),
                    folder,
                },
            )
            .await
        }
        .await;
        match attempt {
            Ok(mut out) => {
                out["ok"] = json!(true);
                out["originalname"] = json!(originalname);
                results.push(out);
            }
            Err(e) => results.push(json!({"ok": false,
                "originalname": originalname,
                "error": e.0.message.as_str().unwrap_or("error").to_string()})),
        }
    }
    if count == 0 {
        return Err(ApiError::bad("No files uploaded"));
    }
    Ok(Json(json!({"data": results})))
}

/// Keep DbPool import used by seam impls in bin.
pub fn _assert_pool(_: &Arc<DbPool>) {}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    #[test]
    fn multipart_order_and_fields() {
        let body = b"--b\r\nContent-Disposition: form-data; name=\"folder\"\r\n\r\nproducts\r\n--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n\x89PNG\r\n--b--\r\n";
        let parts = parse_parts("multipart/form-data; boundary=b", body);
        assert_eq!(parts.len(), 2);
        assert_eq!(field(&parts, "folder").as_deref(), Some("products"));
        assert_eq!(parts[1].filename.as_deref(), Some("a.png"));
        assert_eq!(parts[1].content, b"\x89PNG");
    }
    #[test]
    fn key_scheme_node() {
        let t = Uuid::nil();
        assert_eq!(
            storage_key(t, "products", "image/png", "x.png"),
            format!("tenants/{t}/products/x.png")
        );
        assert_eq!(
            storage_key(t, "", "image/png", "x.png"),
            format!("tenants/{t}/media/x.png")
        );
        assert_eq!(
            storage_key(t, "inbox", "audio/mpeg", "v.mp3"),
            format!("tenants/{t}/inbox/voice/v.mp3")
        );
        assert_eq!(
            storage_key(t, "custom", "image/png", "x.png"),
            format!("tenants/{t}/media/custom/x.png")
        );
        assert_eq!(sanitise_leaf("../../My Photo!!.png", ".png"), "My-Photo");
        assert_eq!(file_url("a/b c.png"), "/api/files?key=a%2Fb%20c.png");
    }
}
