//! Wave 18 import handlers: upload (multipart analyze),
//! preview draft, commit import, source file. Node:
//! courier-settlement.controller.ts uploadInvoice/previewDraft/
//! commitImport/sourceFile. Storage seam: Rust has no storage
//! wiring in SettlementState, so uploaded bytes are analyzed
//! in-memory and fileStorageId stays NULL (Node storeFile
//! failure parity); preview/import/source read stored bytes
//! only when fileStorageId is an http(s) URL, otherwise the
//! Node-shaped 400 / honest 501 seam error.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_db::{TxOptions, with_tenant};
use serde_json::Value;

use super::dto::{ActorContext, ApiError};
use super::handlers::{HandlerResult, SettlementState, read_opts, tenant_uuid};
use super::repo_courier_analyze::analyze;
use super::repo_courier_commit::commit;
use super::repo_courier_import::{DRAFT_STATES, load_invoice_file, prepare};
use super::repo_courier_preview::build_preview;
use super::repo_courier_write::conflict;
use crate::tenant_middleware::TenantContext;

struct MultipartFile {
    filename: String,
    mime: Option<String>,
    bytes: Vec<u8>,
    fields: Vec<(String, String)>,
}

/// Minimal multipart/form-data parser (single file + text
/// fields; Node fastify req.file() contract).
fn parse_multipart(headers: &HeaderMap, body: &[u8]) -> Result<MultipartFile, ApiError> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let boundary = content_type
        .split("boundary=")
        .nth(1)
        .map(|b| b.trim().trim_matches('"').to_string())
        .ok_or_else(|| ApiError::bad("No file uploaded"))?;
    let delim = format!("--{boundary}").into_bytes();
    let mut parts: Vec<&[u8]> = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    while i + delim.len() <= body.len() {
        if &body[i..i + delim.len()] == delim.as_slice() {
            if i > start {
                parts.push(&body[start..i]);
            }
            i += delim.len();
            start = i;
        } else {
            i += 1;
        }
    }
    let mut file: Option<MultipartFile> = None;
    let mut fields: Vec<(String, String)> = Vec::new();
    for part in parts {
        let part = part.strip_prefix(b"\r\n").unwrap_or(part);
        let part = part.strip_prefix(b"\n").unwrap_or(part);
        if part.starts_with(b"--") {
            continue;
        }
        let Some(sep) = find_subslice(part, b"\r\n\r\n")
            .map(|p| (p, 4))
            .or_else(|| find_subslice(part, b"\n\n").map(|p| (p, 2)))
        else {
            continue;
        };
        let (head, data) = (&part[..sep.0], &part[sep.0 + sep.1..]);
        let data = data.strip_suffix(b"\r\n").unwrap_or(data);
        let data = data.strip_suffix(b"\n").unwrap_or(data);
        let head = String::from_utf8_lossy(head).to_lowercase();
        let disposition = head
            .lines()
            .find(|l| l.starts_with("content-disposition:"))
            .unwrap_or_default()
            .to_string();
        let param = |name: &str| -> Option<String> {
            disposition
                .split(&format!("{name}=\""))
                .nth(1)
                .and_then(|s| s.split('"').next())
                .map(str::to_string)
        };
        if let Some(filename) = param("filename") {
            if file.is_none() {
                let mime = head
                    .lines()
                    .find(|l| l.starts_with("content-type:"))
                    .and_then(|l| l.split(':').nth(1))
                    .map(|s| s.trim().to_string());
                file = Some(MultipartFile {
                    filename,
                    mime,
                    bytes: data.to_vec(),
                    fields: vec![],
                });
            }
        } else if let Some(name) = param("name") {
            fields.push((name, String::from_utf8_lossy(data).into_owned()));
        }
    }
    let mut file = file.ok_or_else(|| ApiError::bad("No file uploaded"))?;
    file.fields = fields;
    Ok(file)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// POST invoices/upload (analyze, never commit).
pub(crate) async fn upload(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    headers: HeaderMap,
    body: Bytes,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    if body.len() > 25 * 1024 * 1024 + 1024 * 1024 {
        return Err(ApiError::bad("File exceeds the 25 MB limit"));
    }
    let file = parse_multipart(&headers, &body)?;
    let pick = |k: &str| {
        file.fields
            .iter()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.clone())
    };
    let courier = pick("courier");
    let revision_of = pick("revisionOfId");
    let actor_id = actor.and_then(|Extension(a)| a.0);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                analyze(
                    conn,
                    t,
                    &file.bytes,
                    &file.filename,
                    file.mime.as_deref(),
                    courier.as_deref(),
                    revision_of.as_deref(),
                    actor_id.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

/// Fetch stored original bytes via the URL seam.
async fn stored_bytes(storage_id: Option<&str>) -> Result<Vec<u8>, ApiError> {
    let Some(id) = storage_id else {
        return Err(ApiError::bad(
            "The original file for this draft was not stored — re-upload it to continue.",
        ));
    };
    if !(id.starts_with("https://") || id.starts_with("http://")) {
        return Err(ApiError::not_ported(
            "courier settlement file storage read (non-URL storage key)",
        ));
    }
    let resp = reqwest::get(id)
        .await
        .map_err(|e| ApiError::bad(format!("Unable to read the stored invoice file: {e}")))?;
    if !resp.status().is_success() {
        return Err(ApiError::bad(format!(
            "Unable to read the stored invoice file: HTTP {}",
            resp.status()
        )));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| ApiError::bad(format!("Unable to read the stored invoice file: {e}")))?;
    Ok(bytes.to_vec())
}

/// GET invoices/:id/preview
pub(crate) async fn preview_draft(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let loaded = with_tenant(&state.db, t, read_opts(), |conn| {
        let id = id.clone();
        Box::pin(async move { load_invoice_file(conn, t, &id).await })
    })
    .await?;
    let Some((header, storage, courier)) = loaded else {
        return Err(ApiError::bad("Invoice not found"));
    };
    if !DRAFT_STATES.contains(&header.state.as_str()) {
        return Err(conflict(
            "This invoice has already been imported — open it to review the imported rows.".into(),
        ));
    }
    let bytes = stored_bytes(storage.as_deref()).await?;
    let filename = header
        .file_name
        .clone()
        .unwrap_or_else(|| "invoice.csv".into());
    let mime = header.file_mime.clone();
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move {
                let p = prepare(
                    conn,
                    t,
                    &bytes,
                    &filename,
                    mime.as_deref(),
                    Some(&courier),
                    None,
                    Some(&header.id),
                )
                .await?;
                build_preview(conn, t, &p, &header, true).await
            })
        })
        .await?,
    ))
}

/// POST invoices/:id/import (sync commit; async queue leg not
/// ported — see repo_courier_import doc).
pub(crate) async fn import_invoice(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let loaded = with_tenant(&state.db, t, read_opts(), |conn| {
        let id = id.clone();
        Box::pin(async move { load_invoice_file(conn, t, &id).await })
    })
    .await?;
    let Some((header, storage, courier)) = loaded else {
        return Err(ApiError::bad("Invoice not found"));
    };
    if !DRAFT_STATES.contains(&header.state.as_str()) && header.state != "IMPORTING" {
        return Err(conflict("This invoice has already been imported.".into()));
    }
    let bytes = stored_bytes(storage.as_deref()).await?;
    let filename = header
        .file_name
        .clone()
        .unwrap_or_else(|| "invoice.csv".into());
    let mime = header.file_mime.clone();
    let actor_id = actor.and_then(|Extension(a)| a.0);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                commit(
                    conn,
                    t,
                    &id,
                    &bytes,
                    &filename,
                    mime.as_deref(),
                    Some(&courier),
                    actor_id.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

/// GET invoices/:id/source (original bytes inline).
pub(crate) async fn source_file(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let t = tenant_uuid(&ctx)?;
    let loaded = with_tenant(&state.db, t, read_opts(), |conn| {
        let id = id.clone();
        Box::pin(async move { load_invoice_file(conn, t, &id).await })
    })
    .await?;
    let Some((header, storage, _courier)) = loaded else {
        return Err(ApiError::bad(
            "The original file was not stored for this invoice",
        ));
    };
    if storage.is_none() {
        return Err(ApiError::bad(
            "The original file was not stored for this invoice",
        ));
    }
    let bytes = stored_bytes(storage.as_deref()).await?;
    let filename = header
        .file_name
        .clone()
        .unwrap_or_else(|| "invoice".into())
        .replace(['"', '\\'], "");
    let mime = header
        .file_mime
        .clone()
        .unwrap_or_else(|| "application/octet-stream".into());
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (header::CONTENT_LENGTH, bytes.len().to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("inline; filename=\"{filename}\""),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        bytes,
    )
        .into_response())
}

/// Keep Value import used in all builds.
#[allow(dead_code)]
fn _value_marker(_: Value) {}
