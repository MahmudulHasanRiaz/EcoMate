//! Tenant-media proxy + public media/avatar bytes (Node
//! tenant-media.service.ts, public-media/avatar controllers).
//!
//! Tenant files live in the tenant backend, not the platform DB:
//! resolve tenant in platform DB (unknown -> 404 'Tenant not
//! found.'), then proxy to `/internal/media*` with the service
//! token (env, never logged). Mutations audit after the proxy
//! call via an operator write tx (purpose tenant-media.*).
//! Public bytes: DB row + local-driver file; R2 rows answer the
//! Node stub's 503 (driver unwired in Node too).

use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};

use super::handlers::{bad, check_media_id, check_uuid, effective_settings, local_path};
use super::{dto, repo};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::proxy;
use crate::state::PlatformState;

const FETCH_TIMEOUT: Duration = Duration::from_secs(10);

fn gateway(message: String) -> ApiError {
    ApiError(HttpError::new(502, message))
}

/// Load tenant slug (platform DB gate) or Node 404.
async fn load_tenant(state: &PlatformState, tenant_id: &str) -> Result<String, ApiError> {
    let tenant_id = tenant_id.to_string();
    let slug = state
        .system_read("media.read", |conn| {
            Box::pin(async move { repo::tenant_slug(conn, &tenant_id).await })
        })
        .await?;
    slug.ok_or_else(|| ApiError(HttpError::not_found("Tenant not found.")))
}

/// One tenant-backend call with Node error mapping:
/// 404 -> 'Media not found.', 400/422 -> BadRequest(text<=300),
/// 409 -> Conflict, else 502. Secret missing -> 502 (Node).
async fn call_backend(
    tenant_id: &str,
    slug: &str,
    path: &str,
    query: &[(String, String)],
    method: &str,
    body: Option<Value>,
) -> Result<proxy::ProxyResponse, ApiError> {
    let Some(secret) = proxy::internal_secret() else {
        return Err(gateway(
            "INTERNAL_SERVICE_SECRET is not configured; tenant media is unavailable".into(),
        ));
    };
    let mut params = vec![
        format!("tenantId={}", proxy::encode_component(tenant_id)),
        format!("slug={}", proxy::encode_component(slug)),
    ];
    for (k, v) in query {
        params.push(format!(
            "{}={}",
            proxy::encode_component(k),
            proxy::encode_component(v)
        ));
    }
    let url = format!(
        "{}/internal/media{}?{}",
        proxy::api_base(),
        path,
        params.join("&")
    );
    let resp = proxy::forward(
        method,
        &url,
        &[("x-platform-service-token", secret)],
        body.map(|b| b.to_string().into_bytes()),
        FETCH_TIMEOUT,
    )
    .await
    .map_err(|e| gateway(format!("Tenant media fetch failed: {e}")))?;
    if (200..300).contains(&resp.status) {
        return Ok(resp);
    }
    let text: String = String::from_utf8_lossy(&resp.body)
        .chars()
        .take(300)
        .collect();
    Err(match resp.status {
        404 => ApiError(HttpError::not_found("Media not found.")),
        400 | 422 => bad(if text.is_empty() {
            "Tenant media request was rejected.".to_string()
        } else {
            text
        }),
        409 => ApiError(HttpError::conflict(if text.is_empty() {
            "Media is attached — detach it first or delete with force.".to_string()
        } else {
            text
        })),
        status => gateway(format!("Tenant media HTTP {status}: {text}")),
    })
}

fn json_body(resp: &proxy::ProxyResponse) -> Result<Value, ApiError> {
    serde_json::from_slice(&resp.body)
        .map_err(|_| gateway("Tenant media returned invalid JSON".into()))
}

/// Post-mutation audit leg: operator write tx, purpose names the
/// action (audit sink intent/completion; no platform row written,
/// Node audit.record parity).
async fn audit_mutation(state: &PlatformState, op: &OperatorContext, action: &str) {
    let result = state
        .write(op, action, |conn| {
            Box::pin(async move {
                sqlx::query("SELECT 1")
                    .execute(&mut *conn)
                    .await
                    .map_err(crate::rowjson::db_err)?;
                Ok::<(), ApiError>(())
            })
        })
        .await;
    if let Err(e) = result {
        // Node AuditService.record is fail-soft after the external
        // mutation; never fail the completed proxy call.
        tracing::warn!(action, error = ?e.0.message, "tenant-media audit failed");
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct TenantListQuery {
    pub q: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub category: Option<String>,
    pub folder: Option<String>,
    pub page: Option<String>,
    #[serde(rename = "perPage")]
    pub per_page: Option<String>,
}

pub async fn tenant_list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(tenant_id): Path<String>,
    Query(q): Query<TenantListQuery>,
) -> HandlerResult {
    require_read(&ctx)?;
    check_uuid(&tenant_id)?;
    let slug = load_tenant(&state, &tenant_id).await?;
    let query = dto::tenant_list_query(
        q.q.as_deref(),
        q.kind.as_deref(),
        q.category.as_deref(),
        q.folder.as_deref(),
        q.page.as_deref(),
        q.per_page.as_deref(),
    );
    let resp = call_backend(&tenant_id, &slug, "", &query, "GET", None).await?;
    let payload = json_body(&resp)?;
    if !payload["data"].is_array() || payload["meta"].is_null() {
        return Err(gateway(
            "Tenant media returned an unexpected payload".into(),
        ));
    }
    Ok(Json(payload))
}

pub async fn tenant_folders(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    require_read(&ctx)?;
    check_uuid(&tenant_id)?;
    let slug = load_tenant(&state, &tenant_id).await?;
    let resp = call_backend(&tenant_id, &slug, "/folders", &[], "GET", None).await?;
    let payload = json_body(&resp)?;
    if !payload["folders"].is_array() {
        return Err(gateway(
            "Tenant media folders returned an unexpected payload".into(),
        ));
    }
    Ok(Json(payload))
}

async fn tenant_detail_value(tenant_id: &str, slug: &str, id: &str) -> Result<Value, ApiError> {
    let path = format!("/{}", proxy::encode_component(id));
    let resp = call_backend(tenant_id, slug, &path, &[], "GET", None).await?;
    let payload = json_body(&resp)?;
    if payload["id"].is_null() {
        return Err(gateway(
            "Tenant media returned an unexpected payload".into(),
        ));
    }
    Ok(payload)
}

pub async fn tenant_detail(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((tenant_id, id)): Path<(String, String)>,
) -> HandlerResult {
    require_read(&ctx)?;
    check_uuid(&tenant_id)?;
    check_uuid(&id)?;
    let slug = load_tenant(&state, &tenant_id).await?;
    Ok(Json(tenant_detail_value(&tenant_id, &slug, &id).await?))
}

pub async fn tenant_content(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((tenant_id, id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_read(&ctx)?;
    check_uuid(&tenant_id)?;
    check_uuid(&id)?;
    let slug = load_tenant(&state, &tenant_id).await?;
    let path = format!("/{}/content", proxy::encode_component(&id));
    let resp = call_backend(&tenant_id, &slug, &path, &[], "GET", None).await?;
    let mime = resp
        .content_type
        .clone()
        .unwrap_or_else(|| "application/octet-stream".into());
    let filename = resp
        .content_disposition
        .as_deref()
        .and_then(|d| d.split("filename=\"").nth(1))
        .and_then(|rest| rest.split('"').next())
        .unwrap_or("file")
        .to_string();
    let safe: String = filename
        .chars()
        .map(|c| {
            if matches!(c, '"' | '\\' | '\r' | '\n') {
                '_'
            } else {
                c
            }
        })
        .take(200)
        .collect();
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (header::CONTENT_LENGTH, resp.body.len().to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("inline; filename=\"{safe}\""),
            ),
        ],
        Bytes::from(resp.body),
    )
        .into_response())
}

pub async fn tenant_rename(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((tenant_id, id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&tenant_id)?;
    check_uuid(&id)?;
    let next = body["filename"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    if next.is_empty() || next.chars().count() > 255 || next.contains(['/', '\\']) {
        return Err(bad(
            "filename must be a plain file name (1–255 characters, no path separators).",
        ));
    }
    let slug = load_tenant(&state, &tenant_id).await?;
    let path = format!("/{}/rename", proxy::encode_component(&id));
    let resp = call_backend(
        &tenant_id,
        &slug,
        &path,
        &[],
        "PATCH",
        Some(json!({ "filename": next })),
    )
    .await?;
    let payload = json_body(&resp)?;
    if payload["id"].is_null() {
        return Err(gateway(
            "Tenant media returned an unexpected payload".into(),
        ));
    }
    audit_mutation(&state, &op, "tenant-media.rename").await;
    Ok(Json(payload))
}

pub async fn tenant_move(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((tenant_id, id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&tenant_id)?;
    check_uuid(&id)?;
    let folder = body["folder"].as_str().unwrap_or_default().to_string();
    let slug = load_tenant(&state, &tenant_id).await?;
    let path = format!("/{}/move", proxy::encode_component(&id));
    let resp = call_backend(
        &tenant_id,
        &slug,
        &path,
        &[],
        "PATCH",
        Some(json!({ "folder": folder })),
    )
    .await?;
    let payload = json_body(&resp)?;
    if payload["id"].is_null() {
        return Err(gateway(
            "Tenant media returned an unexpected payload".into(),
        ));
    }
    audit_mutation(&state, &op, "tenant-media.move").await;
    Ok(Json(payload))
}

#[derive(Debug, Default, Deserialize)]
pub struct ForceQuery {
    pub force: Option<String>,
}

pub async fn tenant_remove(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((tenant_id, id)): Path<(String, String)>,
    Query(q): Query<ForceQuery>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&tenant_id)?;
    check_uuid(&id)?;
    let force = matches!(q.force.as_deref(), Some("true") | Some("1"));
    let slug = load_tenant(&state, &tenant_id).await?;
    let path = format!("/{}", proxy::encode_component(&id));
    let query: Vec<(String, String)> = if force {
        vec![("force".into(), "true".into())]
    } else {
        Vec::new()
    };
    let resp = call_backend(&tenant_id, &slug, &path, &query, "DELETE", None).await?;
    let payload = json_body(&resp).unwrap_or_else(|_| json!({}));
    audit_mutation(&state, &op, "tenant-media.delete").await;
    Ok(Json(json!({
        "message": payload["message"].as_str().unwrap_or("Media deleted"),
    })))
}

/// Read object bytes for a content row (local driver only; R2 is
/// the Node stub's 503). None = file missing in storage.
async fn read_object(state: &PlatformState, row: &Value) -> Result<Option<Vec<u8>>, ApiError> {
    if row["driver"].as_str() == Some("r2") {
        return Err(ApiError(HttpError::new(
            503,
            "R2 storage is not configured for this deployment. \
             Select the Local driver in Settings → Media, or configure R2 \
             (see docs/saas/media-storage.md).",
        )));
    }
    let settings = effective_settings(state, None).await;
    let root = settings["localPath"].as_str().unwrap_or_default();
    let key = row["objectKey"].as_str().unwrap_or_default();
    let Some(path) = local_path(root, key) else {
        return Err(bad(format!("Invalid storage key: '{key}'")));
    };
    match tokio::fs::read(&path).await {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => {
            tracing::error!(error = %e, "media object read failed");
            Err(ApiError(HttpError::internal()))
        }
    }
}

fn bytes_response(bytes: Vec<u8>, mime: &str, disposition: String, cache: &str) -> Response {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CONTENT_LENGTH, bytes.len().to_string()),
            (header::CONTENT_DISPOSITION, disposition),
            (header::CONTENT_SECURITY_POLICY, "sandbox".to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (
                header::HeaderName::from_static("cross-origin-resource-policy"),
                "cross-origin".to_string(),
            ),
            (header::CACHE_CONTROL, cache.to_string()),
        ],
        Bytes::from(bytes),
    )
        .into_response()
}

#[derive(Debug, Default, Deserialize)]
pub struct DownloadQuery {
    pub download: Option<String>,
}

/// GET /api/public/media/{id} — public bytes, immutable cache.
pub async fn public_content(
    State(state): State<PlatformState>,
    Path(id): Path<String>,
    Query(q): Query<DownloadQuery>,
) -> Result<Response, ApiError> {
    check_media_id(&id)?;
    let row = state
        .system_read("media.read", |conn| {
            Box::pin(async move { repo::content_row(conn, &id).await })
        })
        .await?
        .ok_or_else(|| ApiError(HttpError::not_found("Media asset not found.")))?;
    let bytes = read_object(&state, &row)
        .await?
        .ok_or_else(|| ApiError(HttpError::not_found("Media file not found in storage.")))?;
    let safe: String = row["originalFilename"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if matches!(c, '"' | '\\' | '\r' | '\n') {
                '_'
            } else {
                c
            }
        })
        .take(200)
        .collect();
    let disposition = if q.download.as_deref() == Some("1") {
        format!("attachment; filename=\"{safe}\"")
    } else {
        "inline".to_string()
    };
    Ok(bytes_response(
        bytes,
        row["mimeType"].as_str().unwrap_or_default(),
        disposition,
        "public, max-age=31536000, immutable",
    ))
}

#[derive(Debug, Default, Deserialize)]
pub struct AvatarQuery {
    pub k: Option<String>,
}

/// GET /api/public/avatar/{userId}?k=<key> — capability-gated;
/// every failure is the same 404 (no oracle).
pub async fn public_avatar(
    State(state): State<PlatformState>,
    Path(user_id): Path<String>,
    Query(q): Query<AvatarQuery>,
) -> Result<Response, ApiError> {
    let not_found = || ApiError(HttpError::not_found("Avatar not found."));
    if check_media_id(&user_id).is_err() {
        return Err(not_found());
    }
    let Some(key) = q.k.filter(|k| !k.is_empty()) else {
        return Err(not_found());
    };
    let row = state
        .system_read("media.read", |conn| {
            Box::pin(async move { repo::avatar_row(conn, &user_id, &key).await })
        })
        .await?
        .ok_or_else(not_found)?;
    let bytes = read_object(&state, &row).await?.ok_or_else(not_found)?;
    Ok(bytes_response(
        bytes,
        row["mimeType"].as_str().unwrap_or_default(),
        "inline".to_string(),
        "private, max-age=3600",
    ))
}
