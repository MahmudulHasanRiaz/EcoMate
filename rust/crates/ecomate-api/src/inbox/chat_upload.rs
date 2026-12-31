//! Wave 24 chat-media upload core (Node inbox-channels
//! storeChatMedia + chat-media.ts + voice-transcode decision),
//! shared by staff upload (inbox) and visitor upload
//! (inbox_extra). Guardrails exact: allow-list, per-kind
//! size/duration caps, magic bytes, document signatures,
//! per-conversation/per-tenant rate limits. Storage ingest
//! mirrors media wave-18 (sha256 dedup, tenant storage config
//! via seam_impls, Media row, folder 'inbox').
//! EVERY voice upload is normalized to AAC-LC M4A via an
//! external ffmpeg process (FFMPEG_PATH or `ffmpeg` on PATH,
//! wave 28) — even already-AAC EcoChat recordings, whose
//! container (moov-at-end, edit list) Instagram rejects while
//! Messenger accepts it. The distroless runtime image ships no
//! ffmpeg: when
//! the executable is absent the leg stays a named conditional 501
//! with the exact reason, never a stored-as-is fake success.
//! Image re-encode: Node stores validated original when sharp
//! is unavailable — same fallback here (named gap).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::handlers::{ApiErr, InboxState};
use crate::media::MediaStorage;
use crate::seam_impls::TenantMediaStorage;

pub struct UploadFile {
    pub buffer: Vec<u8>,
    pub mimetype: String,
    pub filename: String,
    pub duration_seconds: Option<f64>,
}

pub struct Part {
    pub name: String,
    pub filename: Option<String>,
    pub mimetype: String,
    pub content: Vec<u8>,
}

/// Minimal multipart/form-data parser (same shape as media
/// wave-18: split on boundary, headers per part; no nested /
/// RFC 5987 — named gap). Fields after the file part are read
/// too (whole body buffered; Node drain-first parity).
pub fn parse_parts(content_type: &str, body: &[u8]) -> Vec<Part> {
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
        // Keep full content-type (codecs param matters for voice).
        let mimetype = lower
            .lines()
            .find_map(|l| l.trim().strip_prefix("content-type:"))
            .map(|v| v.trim().to_string())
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

/// Extract first file part + text fields (Node req.file()).
pub fn file_and_fields(
    content_type: &str,
    body: &[u8],
) -> Option<(UploadFile, HashMap<String, String>)> {
    let parts = parse_parts(content_type, body);
    let mut fields = HashMap::new();
    for p in &parts {
        if p.filename.is_none() {
            fields.insert(
                p.name.clone(),
                String::from_utf8_lossy(&p.content).to_string(),
            );
        }
    }
    let file = parts.into_iter().find(|p| p.filename.is_some())?;
    let duration = fields
        .get("durationSeconds")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|d| d.is_finite());
    Some((
        UploadFile {
            buffer: file.content,
            mimetype: file.mimetype,
            filename: file.filename.unwrap_or_else(|| "upload".into()),
            duration_seconds: duration,
        },
        fields,
    ))
}

const UNSUPPORTED: &str = "Only photos (JPG, PNG, WebP, GIF, AVIF), short videos (MP4, WebM, up to 10 MB / 60 seconds), voice messages, documents (PDF, Word, Excel, PowerPoint, TXT, CSV, up to 16 MB) and stickers (WebP/PNG, up to 1 MB) are allowed in live chat.";

fn classify(mime: &str) -> Option<&'static str> {
    match mime {
        "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "image/avif" => Some("image"),
        "video/mp4" | "video/webm" | "video/quicktime" => Some("video"),
        "audio/webm" | "audio/ogg" | "audio/mp4" | "audio/mpeg" | "audio/wav" | "audio/x-m4a" => {
            Some("voice")
        }
        "application/pdf"
        | "application/msword"
        | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        | "application/vnd.ms-excel"
        | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        | "application/vnd.ms-powerpoint"
        | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        | "text/plain"
        | "text/csv" => Some("file"),
        _ => None,
    }
}

fn too_large(kind: &str) -> &'static str {
    match kind {
        "video" => {
            "That video is too large for live chat (max 10 MB and 60 seconds). Please send a shorter clip, or message us on Messenger or WhatsApp instead."
        }
        "voice" => {
            "That voice message is too large for live chat (max 5 MB). Please record a shorter message (up to 2 minutes)."
        }
        "file" => "That file is too large for live chat (max 16 MB). Please send a smaller file.",
        _ => "That photo is too large for live chat (max 5 MB). Please send a smaller photo.",
    }
}

/// Node validateChatMediaFile + validateDocumentMagicBytes.
pub fn validate_chat_media(file: &UploadFile) -> Result<&'static str, HttpError> {
    let mime = file
        .mimetype
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let Some(kind) = classify(&mime) else {
        return Err(HttpError::bad_request(UNSUPPORTED));
    };
    let max: usize = match kind {
        "video" => 10 * 1024 * 1024,
        "file" => 16 * 1024 * 1024,
        _ => 5 * 1024 * 1024,
    };
    if file.buffer.len() > max {
        return Err(HttpError::bad_request(too_large(kind)));
    }
    ecomate_domain::media::validate_magic_bytes(&file.buffer, &mime)
        .map_err(|e| HttpError::bad_request(e.to_string()))?;
    // Document signatures.
    let starts = |bytes: &[u8]| file.buffer.starts_with(bytes);
    let bad_sig = || HttpError::bad_request(format!("Invalid file signature for {mime}"));
    if mime == "application/pdf" && !starts(b"%PDF-") {
        return Err(bad_sig());
    }
    if mime.contains("openxmlformats") && !starts(&[0x50, 0x4b, 0x03, 0x04]) {
        return Err(bad_sig());
    }
    if matches!(
        mime.as_str(),
        "application/msword" | "application/vnd.ms-excel" | "application/vnd.ms-powerpoint"
    ) && !starts(&[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    {
        return Err(bad_sig());
    }
    if let Some(duration) = file.duration_seconds {
        if !duration.is_finite() || duration <= 0.0 {
            return Err(HttpError::bad_request("Invalid media duration"));
        }
        let max_seconds = match kind {
            "video" => Some(60.0),
            "voice" => Some(120.0),
            _ => None,
        };
        if let Some(m) = max_seconds
            && duration > m
        {
            return Err(HttpError::bad_request(if kind == "video" {
                "Videos in live chat must be 60 seconds or shorter. Please send a shorter clip, or message us on Messenger or WhatsApp instead."
            } else {
                "Voice messages in live chat must be 2 minutes or shorter. Please record a shorter message."
            }));
        }
    }
    Ok(kind)
}

/// Node needsVoiceTranscode + byte-probe stand-in for ffprobe:
/// passthrough only universal container, no non-AAC declaration,
/// and an `mp4a` sample entry with no Opus entry in the bytes.
fn voice_needs_transcode(file: &UploadFile) -> bool {
    let mime = file
        .mimetype
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !matches!(mime.as_str(), "audio/mp4" | "audio/x-m4a") {
        return true;
    }
    let declared = file
        .mimetype
        .to_ascii_lowercase()
        .split("codecs=")
        .nth(1)
        .map(|c| {
            c.trim_matches(['"', ' '])
                .split(';')
                .next()
                .unwrap_or("")
                .to_string()
        });
    if let Some(codec) = declared
        && codec != "aac"
        && !codec.starts_with("mp4a")
    {
        return true;
    }
    let has = |needle: &[u8]| file.buffer.windows(needle.len()).any(|w| w == needle);
    !(has(b"mp4a") && !has(b"Opus") && !has(b"opus"))
}

// Rate limits: 10/10min per conversation, 200/1h per tenant
// (Node in-memory fallback; Redis counter seam absent — named).
static BUCKETS: Mutex<Option<HashMap<String, (u64, i64)>>> = Mutex::new(None);

fn check_rate(tenant_id: &str, conversation_id: &str) -> Result<(), HttpError> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut guard = BUCKETS.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    let mut over = false;
    for (key, limit, window) in [
        (
            format!("chat-media:{tenant_id}:{conversation_id}"),
            10u64,
            600_000i64,
        ),
        (format!("chat-media-tenant:{tenant_id}"), 200, 3_600_000),
    ] {
        let entry = map.entry(key).or_insert((0, now + window));
        if entry.1 <= now {
            *entry = (0, now + window);
        }
        entry.0 += 1;
        if entry.0 > limit {
            over = true;
        }
    }
    if over {
        Err(HttpError::new(
            429,
            "Too many media uploads right now. Please wait a few minutes and try again.",
        ))
    } else {
        Ok(())
    }
}

fn mime_ext(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/avif" => ".avif",
        "video/webm" => ".webm",
        "video/quicktime" => ".mov",
        "video/mp4" => ".mp4",
        "audio/mpeg" => ".mp3",
        "audio/ogg" => ".ogg",
        "audio/webm" => ".webm",
        "audio/wav" => ".wav",
        "audio/mp4" | "audio/x-m4a" => ".m4a",
        "application/pdf" => ".pdf",
        "text/plain" => ".txt",
        "text/csv" => ".csv",
        _ => "",
    }
}

fn sanitise_leaf(desired: &str, ext: &str) -> String {
    let leaf = desired.rsplit('/').next().unwrap_or(desired);
    let base = leaf.strip_suffix(ext).unwrap_or(leaf);
    let clean: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "_. -".contains(*c))
        .collect::<String>()
        .trim()
        .chars()
        .take(100)
        .collect();
    let clean = clean.replace(' ', "-");
    if clean.trim_matches('-').is_empty() {
        "file".to_string()
    } else {
        clean
    }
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

/// Node storeChatMedia: validate -> rate -> voice gate -> ingest
/// (dedup by sha256, storage put, Media row) -> attachment shape.
/// Transcode voice bytes to AAC-LC M4A via external ffmpeg.
/// Absent executable = named conditional 501 (module doc);
/// conversion failure = 400, stderr never returned to the client.
async fn transcode_voice(file: &UploadFile) -> Result<Vec<u8>, HttpError> {
    let ffmpeg = std::env::var("FFMPEG_PATH")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "ffmpeg".to_string());
    let dir = std::env::temp_dir();
    let stem = format!("ecomate-voice-{}", Uuid::new_v4().simple());
    let in_path = dir.join(format!("{stem}.in"));
    let out_path = dir.join(format!("{stem}.m4a"));
    let cleanup = |a: &std::path::Path, b: &std::path::Path| {
        let _ = std::fs::remove_file(a);
        let _ = std::fs::remove_file(b);
    };
    if std::fs::write(&in_path, &file.buffer).is_err() {
        return Err(HttpError::internal());
    }
    let run = tokio::process::Command::new(&ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-y", "-i"])
        .arg(&in_path)
        .args([
            "-vn",
            "-c:a",
            "aac",
            "-profile:a",
            "aac_low",
            "-b:a",
            "64k",
            "-ac",
            "1",
            "-ar",
            "44100",
            "-map_metadata",
            "-1",
            "-movflags",
            "+faststart",
            "-use_editlist",
            "0",
            // M4A major brand, not generic isom: Instagram's
            // fetcher reads format from brand + Content-Type +
            // .m4a path and refused isom-branded voice as an
            // unsupported format while Messenger accepted it.
            "-brand",
            "M4A ",
            "-f",
            "mp4",
        ])
        .arg(&out_path)
        .kill_on_drop(true)
        .output();
    let output = match tokio::time::timeout(std::time::Duration::from_secs(30), run).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            cleanup(&in_path, &out_path);
            // Detail in the log, never the client (Boss: no raw
            // error). Image now ships ffmpeg for tenant-api; this
            // is the belt-and-braces path.
            tracing::error!("voice transcode blocked: ffmpeg not found");
            return Err(HttpError::new(
                501,
                "Voice conversion is temporarily unavailable. Please try again shortly.",
            ));
        }
        Ok(Err(_)) => {
            cleanup(&in_path, &out_path);
            return Err(HttpError::internal());
        }
        Err(_) => {
            cleanup(&in_path, &out_path);
            return Err(HttpError::bad_request(
                "Voice message conversion timed out. Please record a shorter message.",
            ));
        }
    };
    if !output.status.success() {
        tracing::warn!(code = ?output.status.code(), "ffmpeg voice transcode failed");
        cleanup(&in_path, &out_path);
        return Err(HttpError::bad_request(
            "That voice message could not be converted. Please record it again.",
        ));
    }
    let bytes = std::fs::read(&out_path).unwrap_or_default();
    cleanup(&in_path, &out_path);
    if !verify_normalized_voice(&bytes) {
        tracing::error!(
            bytes = bytes.len(),
            "ffmpeg voice output failed container verification"
        );
        return Err(HttpError::bad_request(
            "That voice message could not be converted. Please record it again.",
        ));
    }
    Ok(bytes)
}

/// Normalized voice container contract Meta (esp. Instagram)
/// accepts: ftyp first with M4A major brand, moov before mdat
/// (faststart, so a range-probing fetcher sees the index), an
/// mp4a sample entry, and no edit list (edts) — Android
/// MediaRecorder AAC carries edts + moov-at-end and IG rejects
/// it as unsupported format even though the codec is AAC.
fn verify_normalized_voice(bytes: &[u8]) -> bool {
    if bytes.len() < 16 || &bytes[4..8] != b"ftyp" || &bytes[8..12] != b"M4A " {
        return false;
    }
    let pos = |needle: &[u8]| bytes.windows(needle.len()).position(|w| w == needle);
    let (Some(moov), Some(mdat), Some(_mp4a)) = (pos(b"moov"), pos(b"mdat"), pos(b"mp4a")) else {
        return false;
    };
    moov < mdat && pos(b"edts").is_none()
}

/// Normalize any voice bytes (upload or stored retry bytes) to
/// the verified AAC-LC 44.1kHz mono faststart M4A above. Never
/// a passthrough: container shape, not codec, was the IG root.
pub(crate) async fn normalize_voice(file: &UploadFile) -> Result<Vec<u8>, HttpError> {
    transcode_voice(file).await
}

/// Storage key inside an attachment URL (`/api/files?key=...`,
/// percent-encoded) or a bare `tenants/...` name. Tenant-scoped
/// by the caller before any storage read.
fn attachment_storage_key(attachment: &Value) -> Option<String> {
    if let Some(url) = attachment["url"].as_str()
        && let Some(query) = url.split('?').nth(1)
        && let Some(raw) = query.split('&').find_map(|pair| pair.strip_prefix("key="))
    {
        let mut out = Vec::with_capacity(raw.len());
        let bytes = raw.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%'
                && i + 2 < bytes.len()
                && let (Some(hi), Some(lo)) = (
                    (bytes[i + 1] as char).to_digit(16),
                    (bytes[i + 2] as char).to_digit(16),
                )
            {
                out.push((hi * 16 + lo) as u8);
                i += 3;
            } else {
                out.push(bytes[i]);
                i += 1;
            }
        }
        let key = String::from_utf8_lossy(&out).into_owned();
        if !key.is_empty() {
            return Some(key);
        }
    }
    attachment["name"]
        .as_str()
        .filter(|name| name.starts_with("tenants/"))
        .map(str::to_string)
}

fn is_voice_attachment(attachment: &Value) -> bool {
    attachment["kind"].as_str() == Some("voice")
        || attachment["mimeType"]
            .as_str()
            .is_some_and(|m| m.starts_with("audio/"))
}

/// FAILED voice retry must not resend the exact bytes Meta
/// already refused. Before the retry transaction requeues the
/// row, load the stored attachment, re-normalize it, store the
/// result as a NEW media object and return the replacement
/// attachment for the requeue to stamp into metadata. Returns
/// None when there is no FAILED voice row to heal (normal send
/// / text / already-sent). A normalization failure is an error:
/// the row stays FAILED with a visible reason instead of
/// silently re-refusing at Meta.
pub(crate) async fn renormalize_failed_voice(
    db: &Arc<DbPool>,
    tenant_id: Uuid,
    conversation_id: &str,
    client_message_id: &str,
) -> Result<Option<Value>, HttpError> {
    let tenant = tenant_id.to_string();
    let conv = conversation_id.to_string();
    let cmid = client_message_id.to_string();
    let existing = with_tenant(
        db,
        tenant_id,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        },
        |conn| {
            Box::pin(async move {
                super::repo_list::message_by_client_id(conn, &tenant, &conv, &cmid)
                    .await
                    .map_err(ApiErr)
            })
        },
    )
    .await
    .map_err(|ApiErr(e)| e)?;
    let Some(existing) = existing else {
        return Ok(None);
    };
    if existing["direction"] != "OUTBOUND" || existing["status"] != "FAILED" {
        return Ok(None);
    }
    let attachment = existing["metadata"]["attachment"].clone();
    if !is_voice_attachment(&attachment) {
        return Ok(None);
    }
    let Some(key) = attachment_storage_key(&attachment) else {
        return Err(HttpError::bad_request(
            "That voice message can no longer be found. Please record it again.",
        ));
    };
    // Tenant isolation: only this tenant's voice objects.
    if !key.starts_with(&format!("tenants/{tenant_id}/")) || !key.contains("/inbox/voice/") {
        return Err(HttpError::bad_request(
            "That voice message can no longer be found. Please record it again.",
        ));
    }
    let storage = TenantMediaStorage::new(Arc::clone(db));
    let stored = storage.get(tenant_id, &key).await.map_err(|_| {
        HttpError::bad_request("That voice message can no longer be found. Please record it again.")
    })?;
    let normalized = normalize_voice(&UploadFile {
        buffer: stored,
        mimetype: attachment["mimeType"]
            .as_str()
            .unwrap_or("audio/mp4")
            .to_string(),
        filename: "voice.m4a".to_string(),
        duration_seconds: attachment["durationSeconds"].as_f64(),
    })
    .await?;
    let hash: String = Sha256::digest(&normalized)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let duration = attachment["durationSeconds"].clone();
    // Dedup by normalized hash, same as upload ingest.
    let hash_q = hash.clone();
    let dedup: Option<(String, String, String, i64)> = with_tenant(
        db,
        tenant_id,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        },
        |conn| {
            Box::pin(async move {
                sqlx::query_as(
                    "SELECT id, url, filename, size FROM \"Media\" \
                     WHERE tenant_id = $1::uuid AND hash = $2 LIMIT 1",
                )
                .bind(tenant_id)
                .bind(&hash_q)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| ApiErr(super::repo::db_err(e)))
            })
        },
    )
    .await
    .map_err(|ApiErr(e)| e)?;
    if let Some((id, url, filename, size)) = dedup {
        return Ok(Some(json!({
            "kind": "voice", "url": url, "mimeType": "audio/mp4",
            "sizeBytes": size, "durationSeconds": duration,
            "name": filename, "mediaId": id, "status": "ok",
        })));
    }
    let new_key = format!(
        "tenants/{tenant_id}/inbox/voice/{}-voice.m4a",
        Uuid::new_v4().simple()
    );
    let size = normalized.len() as i64;
    storage
        .put(tenant_id, &new_key, normalized, "audio/mp4")
        .await
        .map_err(|e| HttpError::bad_request(format!("Upload failed: {e}")))?;
    let url = file_url(&new_key);
    let id = Uuid::new_v4().to_string();
    let uploaded_by = existing["senderUserId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let (id2, key2, url2) = (id.clone(), new_key.clone(), url.clone());
    with_tenant(db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO \"Media\" (tenant_id, id, filename, url, \"mimeType\", \
                 size, hash, alt, \"uploadedBy\", folder, \"createdAt\", \"updatedAt\") \
                 VALUES ($1::uuid, $2, $3, $4, 'audio/mp4', $5, $6, NULL, $7, 'inbox', \
                 (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
            )
            .bind(tenant_id)
            .bind(&id2)
            .bind(&key2)
            .bind(&url2)
            .bind(size)
            .bind(&hash)
            .bind(&uploaded_by)
            .execute(&mut *conn)
            .await
            .map_err(|e| ApiErr(super::repo::db_err(e)))?;
            Ok::<_, ApiErr>(())
        })
    })
    .await
    .map_err(|ApiErr(e)| e)?;
    tracing::info!(
        conversation = %conversation_id,
        "FAILED voice retry re-normalized stored bytes to faststart M4A"
    );
    Ok(Some(json!({
        "kind": "voice", "url": url, "mimeType": "audio/mp4",
        "sizeBytes": size, "durationSeconds": duration,
        "name": new_key, "mediaId": id, "status": "ok",
    })))
}

pub async fn store_chat_media(
    state: &Arc<InboxState>,
    tenant_id: Uuid,
    conversation_id: &str,
    mut file: UploadFile,
    uploaded_by: &str,
) -> Result<Value, HttpError> {
    let kind = validate_chat_media(&file)?;
    check_rate(&tenant_id.to_string(), conversation_id)?;
    if kind == "voice" {
        // ALWAYS normalize, AAC included: EcoChat AAC arrives
        // moov-at-end with an edit list, which Instagram
        // refuses as unsupported format (Messenger accepts).
        // voice_needs_transcode now only classifies the input
        // for the log; it no longer gates normalization.
        let needs_transcode = voice_needs_transcode(&file);
        tracing::debug!(needs_transcode, "normalizing voice upload to faststart M4A");
        file.buffer = normalize_voice(&file).await?;
        file.mimetype = "audio/mp4".to_string();
        let stem = file
            .filename
            .rsplit_once('.')
            .map(|(s, _)| s.to_string())
            .unwrap_or_else(|| file.filename.clone());
        file.filename = format!("{stem}.m4a");
    }
    let mime = file
        .mimetype
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    // Canonical container name Meta accepts for IG/Messenger
    // audio; audio/x-m4a is the same bytes under a name some
    // fetchers refuse.
    let mime = if mime == "audio/x-m4a" {
        "audio/mp4".to_string()
    } else {
        mime
    };
    let duration = file
        .duration_seconds
        .filter(|d| d.is_finite())
        .map(|d| d.floor() as i64);
    let hash: String = Sha256::digest(&file.buffer)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    // Dedup: existing Media row by hash returns as-is.
    let existing: Option<(String, String, String, i64, String)> = {
        let hash = hash.clone();
        with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
            Box::pin(async move {
                sqlx::query_as(
                    "SELECT id, url, filename, size, \"mimeType\" FROM \"Media\" \
                     WHERE tenant_id = $1::uuid AND hash = $2 LIMIT 1",
                )
                .bind(tenant_id)
                .bind(&hash)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| ApiErr(super::repo::db_err(e)))
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?
    };
    if let Some((id, url, filename, size, stored_mime)) = existing {
        return Ok(json!({
            "kind": kind, "url": url, "mimeType": stored_mime,
            "sizeBytes": size, "durationSeconds": duration,
            "name": filename, "mediaId": id, "status": "ok",
        }));
    }
    let ext = mime_ext(&mime);
    // Unguessable leaf: inbox media is served by key, so the
    // original filename alone (IMG_1234.jpg) was enumerable
    // cross-tenant. Random prefix = capability; name kept after.
    let leaf = format!(
        "{}-{}{ext}",
        Uuid::new_v4().simple(),
        sanitise_leaf(&file.filename, ext)
    );
    let folder = if mime.starts_with("audio/") {
        "inbox/voice"
    } else {
        "inbox/images"
    };
    // Collision suffix loop scoped to tenant (Node resolveFilename).
    let mut key = format!("tenants/{tenant_id}/{folder}/{leaf}");
    let stem = leaf.strip_suffix(ext).unwrap_or(&leaf).to_string();
    let mut counter = 1;
    loop {
        let k = key.clone();
        let taken: Option<String> =
            with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
                Box::pin(async move {
                    sqlx::query_scalar(
                    "SELECT id FROM \"Media\" WHERE tenant_id = $1::uuid AND filename = $2 LIMIT 1",
                )
                .bind(tenant_id)
                .bind(&k)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| ApiErr(super::repo::db_err(e)))
                })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
        if taken.is_none() {
            break;
        }
        key = format!("tenants/{tenant_id}/{folder}/{stem}-{counter}{ext}");
        counter += 1;
    }
    let storage = TenantMediaStorage::new(Arc::clone(&state.db));
    storage
        .put(tenant_id, &key, file.buffer.clone(), &mime)
        .await
        .map_err(|e| HttpError::bad_request(format!("Upload failed: {e}")))?;
    let url = file_url(&key);
    let id = Uuid::new_v4().to_string();
    let size = file.buffer.len() as i64;
    {
        let (id2, key2, url2, mime2, by) = (
            id.clone(),
            key.clone(),
            url.clone(),
            mime.clone(),
            uploaded_by.to_string(),
        );
        with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    "INSERT INTO \"Media\" (tenant_id, id, filename, url, \"mimeType\", \
                     size, hash, alt, \"uploadedBy\", folder, \"createdAt\", \"updatedAt\") \
                     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, NULL, $8, 'inbox', \
                     (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
                )
                .bind(tenant_id)
                .bind(&id2)
                .bind(&key2)
                .bind(&url2)
                .bind(&mime2)
                .bind(size)
                .bind(&hash)
                .bind(&by)
                .execute(&mut *conn)
                .await
                .map_err(|e| ApiErr(super::repo::db_err(e)))?;
                Ok::<_, ApiErr>(())
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
    }
    Ok(json!({
        "kind": kind, "url": url, "mimeType": mime,
        "sizeBytes": size, "durationSeconds": duration,
        "name": key, "mediaId": id, "status": "ok",
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn file(mime: &str, buf: Vec<u8>) -> UploadFile {
        UploadFile {
            buffer: buf,
            mimetype: mime.into(),
            filename: "x".into(),
            duration_seconds: None,
        }
    }

    #[test]
    fn validate_kinds_and_magic() {
        assert_eq!(
            validate_chat_media(&file("image/png", b"\x89PNG\r\n\x1a\nrest".to_vec())).unwrap(),
            "image"
        );
        assert!(validate_chat_media(&file("image/png", b"GIF89a".to_vec())).is_err());
        assert!(validate_chat_media(&file("application/zip", b"PK\x03\x04".to_vec())).is_err());
        assert_eq!(
            validate_chat_media(&file("application/pdf", b"%PDF-1.7".to_vec())).unwrap(),
            "file"
        );
        let mut v = file("video/mp4", b"\x00\x00\x00\x18ftypisom".to_vec());
        v.duration_seconds = Some(61.0);
        assert!(validate_chat_media(&v).is_err());
    }

    #[test]
    fn voice_transcode_decision() {
        assert!(voice_needs_transcode(&file("audio/webm", vec![0x1a, 0x45])));
        assert!(voice_needs_transcode(&file(
            "audio/mp4;codecs=opus",
            b"....ftyp....mp4a".to_vec()
        )));
        assert!(!voice_needs_transcode(&file(
            "audio/mp4",
            b"....ftyp....mp4a".to_vec()
        )));
        assert!(voice_needs_transcode(&file(
            "audio/mp4",
            b"....ftyp....Opus".to_vec()
        )));
    }

    #[test]
    fn normalized_voice_container_contract() {
        // ftyp/M4A + moov(mp4a) before mdat, no edts: accept.
        let good = b"\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00....moov....mp4a....mdat....";
        assert!(verify_normalized_voice(good));
        // Android MediaRecorder shape: moov after mdat + edts.
        let recorder = b"\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00....mdat....moov.edts.mp4a";
        assert!(!verify_normalized_voice(recorder));
        // Generic isom brand (old ffmpeg -f mp4 output): reject.
        let isom = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00....moov....mp4a....mdat....";
        assert!(!verify_normalized_voice(isom));
        // Edit list alone also rejects.
        let edts = b"\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00....moov.edts.mp4a.mdat....";
        assert!(!verify_normalized_voice(edts));
        assert!(!verify_normalized_voice(b""));
        assert!(!verify_normalized_voice(b"....ftypM4A "));
    }

    #[test]
    fn retry_attachment_key_extraction() {
        let att = json!({"kind": "voice",
            "url": "/api/files?key=tenants%2Ft1%2Finbox%2Fvoice%2Fabc-voice.m4a"});
        assert_eq!(
            attachment_storage_key(&att).as_deref(),
            Some("tenants/t1/inbox/voice/abc-voice.m4a")
        );
        let by_name = json!({"kind": "voice", "name": "tenants/t1/inbox/voice/x.m4a"});
        assert_eq!(
            attachment_storage_key(&by_name).as_deref(),
            Some("tenants/t1/inbox/voice/x.m4a")
        );
        assert!(attachment_storage_key(&json!({"kind": "voice", "name": "x.m4a"})).is_none());
        assert!(is_voice_attachment(&att));
        assert!(!is_voice_attachment(
            &json!({"kind": "image", "mimeType": "image/png"})
        ));
    }

    #[test]
    fn multipart_fields_after_file() {
        let body = b"--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n--b\r\nContent-Disposition: form-data; name=\"visitorToken\"\r\n\r\ntok123\r\n--b--\r\n";
        let (f, fields) = file_and_fields("multipart/form-data; boundary=b", body).unwrap();
        assert_eq!(f.filename, "a.png");
        assert_eq!(fields["visitorToken"], "tok123");
    }
}
