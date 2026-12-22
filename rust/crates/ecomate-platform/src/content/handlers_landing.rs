//! Landing-content handlers (wave 9 lane C). Publish/restore/
//! health shapes follow controller comments + constants;
//! service file was rate-limited (429), provisional where noted.
//! Cache purge: SUPERADMIN gate, then the landing revalidate
//! HTTP leg when LANDING_INTERNAL_URL is configured; otherwise a
//! named conditional 501 (never a fake purge).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto;
use super::handlers::{ListQuery, bad, check_uuid, pick, req_str};
use super::repo;
use super::repo_landing::{self, LANDING, SECTIONS};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, SUPERADMIN_ONLY, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

pub async fn landing_list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (page, limit) = (
        dto::page_of(q.page.as_deref()),
        dto::limit_of(q.limit.as_deref(), 50),
    );
    let out = state
        .read(&op, "landing-content.read", |conn| {
            Box::pin(async move {
                repo_landing::list_landing(
                    conn,
                    page,
                    limit,
                    q.section.as_deref(),
                    q.locale.as_deref(),
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn landing_health(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "landing-content.read", |conn| {
            Box::pin(async move { repo_landing::health(conn).await })
        })
        .await?;
    Ok(Json(out))
}

fn validate_value(body: &Value) -> Result<(), ApiError> {
    match &body["value"] {
        Value::String(_) | Value::Object(_) => Ok(()),
        _ => Err(bad("value must be a JSON object or a string")),
    }
}

pub async fn landing_create(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let section = req_str(&body, "section")?;
    if !SECTIONS.contains(&section) {
        return Err(bad("section must be one of the following values"));
    }
    let key = req_str(&body, "key")?;
    if key.len() > 80 || !dto::landing_key_ok(key) {
        return Err(bad(
            "key must start with a letter or number, then letters, numbers or hyphens \
             (hero/contact keys are the landing field names, e.g. headlinePart1)",
        ));
    }
    let locale = req_str(&body, "locale")?;
    if !["en", "bn"].contains(&locale) {
        return Err(bad("locale must be one of the following values: en, bn"));
    }
    validate_value(&body)?;
    let mut fields = pick(
        &body,
        &["section", "key", "locale", "value", "sortOrder", "isActive"],
    );
    for (name, value) in [
        ("sortOrder", json!(0)),
        ("isActive", json!(true)),
        ("status", json!("draft")),
        ("version", json!(1)),
    ] {
        if !fields.iter().any(|(n, _)| n == name) {
            fields.push((name.into(), value));
        }
    }
    let out = state
        .write(&op, "landing-content.write", |conn| {
            Box::pin(async move {
                repo::insert_row(
                    conn,
                    "LandingContent",
                    &fields,
                    LANDING,
                    "A landing content row already exists for this section, key and locale",
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn landing_update(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    if body.get("value").is_some() {
        validate_value(&body)?;
    }
    let fields = pick(&body, &["value", "sortOrder", "isActive"]);
    let expected = body["expectedVersion"].as_i64();
    let out = state
        .write(&op, "landing-content.write", |conn| {
            Box::pin(async move {
                let current = repo_landing::landing_by_id(conn, &id).await?;
                let Some(current) = current else {
                    return Err(ApiError(HttpError::not_found("Landing content not found")));
                };
                if let Some(expected) = expected
                    && current["version"].as_i64() != Some(expected)
                {
                    return Err(ApiError(HttpError::conflict(
                        "Landing content was changed by someone else",
                    )));
                }
                repo::update_row(
                    conn,
                    "LandingContent",
                    &id,
                    &fields,
                    LANDING,
                    "Landing content conflict",
                )
                .await
            })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Landing content not found"))),
    }
}

pub async fn landing_delete(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let done = state
        .write(&op, "landing-content.write", |conn| {
            Box::pin(async move { repo::delete_row(conn, "LandingContent", &id).await })
        })
        .await?;
    if done {
        Ok(Json(json!({"deleted": true})))
    } else {
        Err(ApiError(HttpError::not_found("Landing content not found")))
    }
}

/// Publish: status -> published (idempotent), revision snapshot.
/// cachePurged=false here — revalidate leg not ported (honest).
pub async fn landing_publish(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let actor = op.id.clone();
    let out = state
        .write(&op, "landing-content.publish", |conn| {
            Box::pin(async move {
                let current = repo_landing::landing_by_id(conn, &id).await?;
                let Some(current) = current else {
                    return Err(ApiError(HttpError::not_found("Landing content not found")));
                };
                if current["status"].as_str() == Some("published") {
                    return Ok(current);
                }
                let updated = repo::update_row(
                    conn,
                    "LandingContent",
                    &id,
                    &[("status".into(), json!("published"))],
                    LANDING,
                    "Landing content conflict",
                )
                .await?
                .ok_or_else(|| ApiError(HttpError::not_found("Landing content not found")))?;
                repo_landing::insert_revision(
                    conn,
                    &id,
                    updated["version"].as_i64().unwrap_or(1),
                    &updated["value"],
                    &actor,
                    Some("publish"),
                )
                .await?;
                Ok(updated)
            })
        })
        .await?;
    let mut out = out;
    out["cachePurged"] = json!(false);
    Ok(Json(out))
}

pub async fn landing_revisions(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let out = state
        .read(&op, "landing-content.read", |conn| {
            Box::pin(async move { repo_landing::revisions(conn, &id).await })
        })
        .await?;
    match out {
        Some(rows) => Ok(Json(Value::Array(rows))),
        None => Err(ApiError(HttpError::not_found("Landing content not found"))),
    }
}

/// Forward-only restore: version++, status draft, revision value.
pub async fn landing_restore(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, revision_id)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    check_uuid(&revision_id)?;
    let out = state
        .write(&op, "landing-content.restore", |conn| {
            Box::pin(async move {
                let current = repo_landing::landing_by_id(conn, &id).await?;
                let Some(current) = current else {
                    return Err(ApiError(HttpError::not_found("Landing content not found")));
                };
                let revision = repo_landing::revision_by_id(conn, &id, &revision_id).await?;
                let Some(revision) = revision else {
                    return Err(ApiError(HttpError::not_found("Revision not found")));
                };
                let next_version = current["version"].as_i64().unwrap_or(1) + 1;
                repo::update_row(
                    conn,
                    "LandingContent",
                    &id,
                    &[
                        ("value".into(), revision["value"].clone()),
                        ("status".into(), json!("draft")),
                        ("version".into(), json!(next_version)),
                    ],
                    LANDING,
                    "Landing content conflict",
                )
                .await?
                .ok_or_else(|| ApiError(HttpError::not_found("Landing content not found")))
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn public_landing(State(state): State<PlatformState>) -> HandlerResult {
    let out = state
        .system_read("landing-content.read", |conn| {
            Box::pin(async move { repo_landing::public_grouped(conn).await })
        })
        .await?;
    Ok(Json(out))
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct LegalQuery {
    pub locale: Option<String>,
}

pub async fn public_legal(
    State(state): State<PlatformState>,
    Path(doc): Path<String>,
    Query(q): Query<LegalQuery>,
) -> HandlerResult {
    if !["privacy", "terms"].contains(&doc.as_str()) {
        return Err(ApiError(HttpError::not_found("Legal document not found")));
    }
    let section = format!("legal.{doc}");
    let locale = q.locale.as_deref().unwrap_or("en").to_string();
    let out = state
        .system_read("landing-content.read", |conn| {
            Box::pin(async move { repo_landing::public_legal(conn, &section, &locale).await })
        })
        .await?;
    Ok(Json(out))
}

/// POST /api/landing-cache/purge (SUPERADMIN only).
///
/// Real revalidate leg when `LANDING_INTERNAL_URL` is configured
/// (Node landing-cache.service.ts env contract): POST
/// `{base}/api/revalidate` with the internal service token (and
/// `x-revalidation-secret` when REVALIDATION_SECRET is set —
/// secrets travel only in those headers to the landing service,
/// never logged or returned). Optional body `{paths, tags}` is
/// forwarded verbatim; absent body purges everything (`{}`).
/// Unconfigured = named conditional 501 after the gate; upstream
/// failure = 502 with the HTTP status, never a fake purge.
pub async fn cache_purge(
    ctx: Option<Extension<OperatorContext>>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let base = std::env::var("LANDING_INTERNAL_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| v.starts_with("http://") || v.starts_with("https://"));
    let Some(base) = base else {
        return Err(ApiError(HttpError::new(
            501,
            "landing revalidate (LANDING_INTERNAL_URL) seam is not wired              in Rust (conditional 501; no partial write)",
        )));
    };
    let payload = body
        .map(|Json(v)| v)
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    let mut headers: Vec<(&str, String)> = Vec::new();
    if let Some(secret) = crate::proxy::internal_secret() {
        headers.push(("x-platform-service-token", secret));
    }
    if let Some(secret) = std::env::var("REVALIDATION_SECRET")
        .ok()
        .filter(|v| !v.is_empty())
    {
        headers.push(("x-revalidation-secret", secret));
    }
    let url = format!("{base}/api/revalidate");
    let response = crate::proxy::forward(
        "POST",
        &url,
        &headers,
        Some(payload.to_string().into_bytes()),
        std::time::Duration::from_millis(10_000),
    )
    .await
    .map_err(|e| {
        ApiError(HttpError::new(
            502,
            format!("Landing cache purge failed: {e}"),
        ))
    })?;
    if !(200..300).contains(&response.status) {
        return Err(ApiError(HttpError::new(
            502,
            format!(
                "Landing cache purge failed: landing revalidate HTTP {}",
                response.status
            ),
        )));
    }
    let upstream: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
    Ok(Json(json!({
        "purged": true,
        "status": response.status,
        "upstream": upstream,
    })))
}
