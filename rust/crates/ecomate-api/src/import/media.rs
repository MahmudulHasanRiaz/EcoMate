//! Node MediaService legs the product import uses:
//! `ingestFromUrl` (SSRF-guarded download, sha256 dedup incl. the
//! hash-clone row, storage put, Media row) and `syncEntityImages`
//! (resolve URLs to Media rows, replace attachment set, return
//! canonical URLs). Storage goes through the same tenant storage
//! seam the media module uses, constructed from the pool here
//! because ImportState carries only `db` (bin construction is
//! outside this module). Derivatives scheduling has no seam here:
//! Node treats schedule failure as non-fatal and leaves the row
//! UPLOADED, which is what an unscheduled row is.
use super::dto::{Ctx, Fail, SResult};
use crate::media::MediaStorage;
use crate::seam_impls::TenantMediaStorage;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use uuid::Uuid;

pub(super) struct Ingested {
    pub id: String,
    pub url: String,
}

fn mime_ext(mime: &str) -> &'static str {
    // Node MIME_EXT_MAP (storage.service): extension from MIME only.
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

/// Tenant storage key for an ingested file (media module ingest
/// convention: `tenants/{tenant}/media/{leaf}`) + library URL.
fn storage_key(tenant: Uuid, leaf: &str) -> String {
    format!("tenants/{tenant}/media/{leaf}")
}
fn file_url(key: &str) -> String {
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

/// Node assertSafeRemoteUrl: http(s) only, host resolves, no
/// private/loopback/link-local candidate.
async fn assert_safe_remote_url(raw: &str) -> SResult<reqwest::Url> {
    let url: reqwest::Url = raw.parse().map_err(|_| Fail::from("Invalid URL"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(Fail::from("Only http(s) URLs are allowed"));
    }
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| Fail::from("Invalid host"))?
        .to_string();
    let candidates: Vec<std::net::IpAddr> = if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        vec![ip]
    } else {
        let port = url.port_or_known_default().unwrap_or(443);
        tokio::net::lookup_host((host.as_str(), port))
            .await
            .map_err(|_| Fail::from("Failed to resolve URL host"))?
            .map(|a| a.ip())
            .collect()
    };
    if candidates
        .iter()
        .any(|ip| ecomate_domain::tenancy::is_private_ip(&ip.to_string()))
    {
        return Err(Fail::from(
            "Refusing to fetch URL pointing to a private or loopback address",
        ));
    }
    Ok(url)
}

/// Node MediaService.ingestFromUrl (no filename/alt/uploadedBy —
/// the import call site passes none).
pub(super) async fn ingest_from_url(ctx: &Ctx, raw_url: &str) -> SResult<Ingested> {
    let t = ctx.tenant;
    // Known sourceUrl returns as-is.
    let raw = raw_url.to_string();
    let known: Option<(String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, url FROM "Media"
                       WHERE tenant_id=$1::uuid AND "sourceUrl"=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&raw)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if let Some((id, url)) = known {
        return Ok(Ingested { id, url });
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| Fail(format!("Failed to fetch URL: {e}")))?;
    let mut current = raw_url.to_string();
    let mut redirects = 0;
    let (bytes, content_type, final_url) = loop {
        let url = assert_safe_remote_url(&current).await?;
        let resp = client
            .get(url.clone())
            .header(
                reqwest::header::USER_AGENT,
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
            )
            .header(
                reqwest::header::ACCEPT,
                "image/avif,image/webp,image/apng,image/svg+xml,image/*,video/*;q=0.8,*/*;q=0.5",
            )
            .send()
            .await
            .map_err(|e| Fail(format!("Failed to fetch URL: {e}")))?;
        let status = resp.status();
        if status.is_redirection() {
            if redirects >= 5 {
                return Err(Fail::from("Too many redirects"));
            }
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    Fail(format!(
                        "Redirect response missing Location header (status {})",
                        status.as_u16()
                    ))
                })?
                .to_string();
            current = url
                .join(&location)
                .map_err(|_| Fail::from("Invalid URL"))?
                .to_string();
            redirects += 1;
            continue;
        }
        if !status.is_success() {
            return Err(Fail(format!("Failed to fetch URL: {}", status.as_u16())));
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if !content_type.starts_with("image/") && !content_type.starts_with("video/") {
            return Err(Fail::from("URL must point to an image or video"));
        }
        if resp.content_length().is_some_and(|n| n > 25 * 1024 * 1024) {
            return Err(Fail::from("Remote file too large (>25MB)"));
        }
        let mut resp = resp;
        let mut bytes: Vec<u8> = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| Fail(format!("Failed to fetch URL: {e}")))?
        {
            if bytes.len() + chunk.len() > 25 * 1024 * 1024 {
                return Err(Fail::from("Remote file too large (>25MB)"));
            }
            bytes.extend_from_slice(&chunk);
        }
        break (bytes, content_type, url);
    };
    ecomate_domain::media::validate_magic_bytes(&bytes, &content_type)
        .map_err(|e| Fail(e.to_string()))?;
    let hash: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    // Hash dedup: identical bytes under another sourceUrl clone the
    // row (inheriting processing state/manifest/dimensions).
    #[allow(clippy::type_complexity)]
    let existing: Option<(
        String,
        String,
        String,
        String,
        i64,
        Option<String>,
        Option<i64>,
        Option<i64>,
        Option<String>,
        Option<serde_json::Value>,
        Option<String>,
    )> = ctx
        .run(|conn| {
            let hash = hash.clone();
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, url, filename, "mimeType", size, "sourceUrl",
                              width, height, "processingStatus"::text,
                              "derivativeManifest", "blurUrl"
                       FROM "Media" WHERE tenant_id=$1::uuid AND hash=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&hash)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if let Some((
        id,
        url,
        filename,
        mime,
        size,
        source_url,
        width,
        height,
        processing,
        manifest,
        blur,
    )) = existing
    {
        if source_url.as_deref() != Some(raw_url) {
            let new_id = Uuid::new_v4().to_string();
            let (nid, raw2, url2) = (new_id.clone(), raw_url.to_string(), url.clone());
            ctx.run(|conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"INSERT INTO "Media" (tenant_id, id, filename, url, "mimeType",
                             size, hash, "sourceUrl", width, height,
                             "processingStatus", "derivativeManifest", "blurUrl",
                             "createdAt", "updatedAt")
                           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                             COALESCE($11,'UPLOADED'),
                             $12,$13,now(),now())"#,
                    )
                    .bind(t)
                    .bind(&nid)
                    .bind(&filename)
                    .bind(&url2)
                    .bind(&mime)
                    .bind(size)
                    .bind(&hash)
                    .bind(&raw2)
                    .bind(width)
                    .bind(height)
                    .bind(&processing)
                    .bind(&manifest)
                    .bind(&blur)
                    .execute(&mut *conn)
                    .await?;
                    Ok(())
                })
            })
            .await?;
            return Ok(Ingested { id: new_id, url });
        }
        return Ok(Ingested { id, url });
    }

    // Node uploadFromBuffer with no filename: uuid leaf, ext from MIME.
    let _ = final_url;
    let leaf = format!("{}{}", Uuid::new_v4(), mime_ext(&content_type));
    let key = storage_key(t, &leaf);
    let storage = TenantMediaStorage::new(ctx.db.clone());
    storage
        .put(t, &key, bytes.clone(), &content_type)
        .await
        .map_err(Fail)?;
    let url = file_url(&key);
    let id = Uuid::new_v4().to_string();
    let size = bytes.len() as i64;
    let (id2, key2, url2, mime2, raw2) = (
        id.clone(),
        key,
        url.clone(),
        content_type,
        raw_url.to_string(),
    );
    ctx.run(|conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "Media" (tenant_id, id, filename, url, "mimeType",
                     size, hash, "sourceUrl", "processingStatus",
                     "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,
                     'UPLOADED',now(),now())"#,
            )
            .bind(t)
            .bind(&id2)
            .bind(&key2)
            .bind(&url2)
            .bind(&mime2)
            .bind(size)
            .bind(&hash)
            .bind(&raw2)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await?;
    Ok(Ingested { id, url })
}

fn is_local_url(url: &str) -> bool {
    url.starts_with("/uploads/") || url.starts_with("/api/")
}

/// Node resolveOneUrl: known library row (url/sourceUrl/filename),
/// local URL kept untracked, external URL ingested (failure keeps
/// the original URL untracked).
async fn resolve_one_url(ctx: &Ctx, trimmed: &str) -> SResult<(String, Option<String>)> {
    let t = ctx.tenant;
    let fname = trimmed
        .rsplit('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .to_string();
    let needle = trimmed.to_string();
    let known: Option<(String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, url FROM "Media" WHERE tenant_id=$1::uuid
                         AND (url=$2 OR "sourceUrl"=$2
                              OR ($3 <> '' AND filename=$3))
                       ORDER BY "createdAt" DESC LIMIT 1"#,
                )
                .bind(t)
                .bind(&needle)
                .bind(&fname)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if let Some((id, url)) = known {
        return Ok((url, Some(id)));
    }
    if is_local_url(trimmed) {
        return Ok((trimmed.to_string(), None));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        match ingest_from_url(ctx, trimmed).await {
            Ok(ingested) => return Ok((ingested.url, Some(ingested.id))),
            Err(e) => {
                tracing::warn!(url = trimmed, error = %e.0, "Auto-migration failed");
                return Ok((trimmed.to_string(), None));
            }
        }
    }
    Ok((trimmed.to_string(), None))
}

/// Node syncAttachments: replace the entity's attachment set.
async fn sync_attachments(
    ctx: &Ctx,
    entity_type: &str,
    entity_id: &str,
    media_ids: &[String],
) -> SResult<()> {
    let t = ctx.tenant;
    let mut seen = HashSet::new();
    let unique: Vec<String> = media_ids
        .iter()
        .filter(|id| !id.is_empty() && seen.insert((*id).clone()))
        .cloned()
        .collect();
    let (et, ei) = (entity_type.to_string(), entity_id.to_string());
    ctx.run(|conn| {
        Box::pin(async move {
            let keep: Vec<String> = if unique.is_empty() {
                vec!["__none__".to_string()]
            } else {
                unique.clone()
            };
            sqlx::query(
                r#"DELETE FROM "MediaAttachment"
                   WHERE tenant_id=$1::uuid AND "entityType"=$2
                     AND "entityId"=$3 AND NOT ("mediaId" = ANY($4))"#,
            )
            .bind(t)
            .bind(&et)
            .bind(&ei)
            .bind(&keep)
            .execute(&mut *conn)
            .await?;
            for media_id in &unique {
                sqlx::query(
                    r#"INSERT INTO "MediaAttachment"
                         (tenant_id, id, "mediaId", "entityType", "entityId", "createdAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,now())
                       ON CONFLICT DO NOTHING"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(media_id)
                .bind(&et)
                .bind(&ei)
                .execute(&mut *conn)
                .await?;
            }
            Ok(())
        })
    })
    .await
}

/// Node syncEntityImages. Sequential resolve (Node batches 10-wide;
/// result order and semantics identical).
pub(super) async fn sync_entity_images(
    ctx: &Ctx,
    entity_type: &str,
    entity_id: &str,
    urls: &[String],
) -> SResult<Vec<String>> {
    let mut resolved: Vec<(String, Option<String>)> = Vec::new();
    for raw in urls {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        resolved.push(resolve_one_url(ctx, trimmed).await?);
    }
    let media_ids: Vec<String> = resolved.iter().filter_map(|r| r.1.clone()).collect();
    sync_attachments(ctx, entity_type, entity_id, &media_ids).await?;
    Ok(resolved.into_iter().map(|r| r.0).collect())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn key_and_url() {
        let t = Uuid::nil();
        let key = storage_key(t, "a b.jpg");
        assert_eq!(key, format!("tenants/{t}/media/a b.jpg"));
        assert!(file_url(&key).starts_with("/api/files?key=tenants%2F"));
        assert_eq!(mime_ext("image/jpeg"), ".jpg");
        assert_eq!(mime_ext("image/unknown"), "");
        assert!(is_local_url("/uploads/x.jpg"));
        assert!(!is_local_url("https://x/y.jpg"));
    }

    #[tokio::test]
    async fn ssrf_guard() {
        assert!(assert_safe_remote_url("ftp://example.com/x").await.is_err());
        assert!(assert_safe_remote_url("http://127.0.0.1/x").await.is_err());
        assert!(assert_safe_remote_url("not a url").await.is_err());
    }
}
