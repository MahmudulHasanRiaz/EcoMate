//! Entitlements handlers. Snapshot legs read TenantContext.record
//! (features/limits/quota/blockedAreas/planName/validUntil);
//! fields the record does not carry (trustedPostpaid object,
//! full snapshot) are named gaps in COVERAGE.md, never invented. Internal legs:
//! PlatformServiceTokenGuard fail-closed (env token timing-safe +
//! no forwarded headers + private peer). Refresh wakes the
//! registry poller (the same sync the 60s poll runs), awaits the
//! platform re-fetch + in-memory snapshot swap, so a console
//! feature toggle is visible on the next request, not at the
//! next poll.
use super::dto::*;
use super::repo;
use crate::tenant_middleware::{TenantContext, TenantRegistry};
use axum::Json;
use axum::extract::{ConnectInfo, Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::tenancy::{AccessState, TenantRecord, access_state, is_private_ip};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct EntitlementsState {
    pub db: Arc<DbPool>,
    /// Media storage seam for internal-media content/rename/remove
    /// (wave 28); None = named conditional 501 on those legs only.
    pub storage: Option<Arc<dyn crate::media::MediaStorage>>,
    /// Registry refresh trigger (Node TenantRegistrySyncService).
    pub registry: TenantRegistry,
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn ctx_record(
    ctx: &Option<Extension<TenantContext>>,
) -> Result<(Uuid, Arc<TenantRecord>, bool), ApiError> {
    let Extension(c) = ctx
        .as_ref()
        .ok_or_else(|| ApiError::bad("Tenant context required"))?;
    let t: Uuid = c
        .tenant_id
        .parse()
        .map_err(|_| ApiError::bad("Tenant context required"))?;
    Ok((t, Arc::clone(&c.record), c.is_system))
}
fn access_state_str(record: &TenantRecord, is_system: bool) -> &'static str {
    // Node getAccessState string values not in lane evidence;
    // snake_case of the domain enum (unverified, COVERAGE.md).
    match access_state(Some(record), is_system, false, repo::now_sec() * 1000) {
        AccessState::Full => "full",
        AccessState::Grace => "grace",
        AccessState::PaymentPending => "payment_pending",
        AccessState::ReadOnly => "read_only",
        AccessState::Suspended => "suspended",
    }
}
/// Node `getActiveFeatures()` (both /me snapshot and /public):
/// usable features only — dependency orphans are dropped so the
/// dashboard hides them rather than showing a locked option;
/// `*` stays raw. System = record OR context (Node
/// `isSystemTenant`).
fn features(record: &TenantRecord, is_system_ctx: bool) -> Value {
    json!(crate::guard::active_features(
        record.features.as_deref(),
        record.is_system || is_system_ctx,
    ))
}
fn limits_obj(record: &TenantRecord) -> Value {
    let mut m = serde_json::Map::new();
    for (k, v) in &record.limits {
        m.insert(k.clone(), json!(v));
    }
    Value::Object(m)
}

pub async fn me(
    State(s): State<EntitlementsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let (t, record, is_system) = ctx_record(&ctx)?;
    // quotaState: registry quota + live used count (guard SQL).
    let quota_state = match record.quota {
        None => Value::Null,
        Some(q) => {
            let used = with_tenant(&s.db, t, ro(), |conn| {
                Box::pin(async move {
                    repo::quota_used(conn, t, q.period_start_ms, q.period_end_ms).await
                })
            })
            .await?;
            let over = q.included.map(|inc| (used - inc).max(0)).unwrap_or(0);
            json!({
                "included": q.included,
                "used": used,
                "periodStart": q.period_start_ms.map(|ms| repo::rfc3339(ms / 1000)),
                "periodEnd": q.period_end_ms.map(|ms| repo::rfc3339(ms / 1000)),
                "posGraceOrders": q.pos_grace_orders,
                "postpaid": q.postpaid,
                "exhausted": !q.postpaid && q.included.is_some_and(|inc| used >= inc),
                "graceRemaining": (q.pos_grace_orders - over).max(0),
            })
        }
    };
    // Node getSnapshot() fields the record carries; plan object /
    // effectivePricing are not carried — gap, COVERAGE.md.
    Ok(Json(json!({
        "id": record.id,
        "slug": record.slug,
        "name": record.name,
        "status": record.status,
        "isSystem": record.is_system,
        "planName": record.plan_name,
        "validUntil": record.valid_until_ms.map(|ms| repo::rfc3339(ms / 1000)),
        "graceEndsAt": record.grace_ends_at_ms.map(|ms| repo::rfc3339(ms / 1000)),
        "features": features(&record, is_system),
        "limits": limits_obj(&record),
        "blockedAreas": record.blocked_areas,
        "accessState": access_state_str(&record, is_system),
        "subscriptionStatus": record.subscription_status,
        "quotaState": quota_state,
        // Record carries only the postpaid bool (in quota); the
        // trustedPostpaid object shape is a named gap.
        "trustedPostpaid": Value::Null,
    })))
}

pub async fn public(ctx: Option<Extension<TenantContext>>) -> HandlerResult {
    let (_, record, is_system) = ctx_record(&ctx)?;
    Ok(Json(json!({
        "planName": record.plan_name,
        "features": features(&record, is_system),
        "accessState": access_state_str(&record, is_system),
    })))
}

pub async fn usage(
    State(s): State<EntitlementsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let (t, record, is_system) = ctx_record(&ctx)?;
    let limits = record.limits.clone();
    let state_str = access_state_str(&record, is_system).to_string();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(
            async move { repo::usage_snapshot(conn, t, None, &limits, None, &state_str).await },
        )
    })
    .await?;
    Ok(Json(out))
}

/// Timing-safe equality (length leak matches Node).
fn secret_matches(provided: &str, expected: &str) -> bool {
    let (a, b) = (provided.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}
/// Node PlatformServiceTokenGuard / isDirectPlatformServiceRequest:
/// INTERNAL_SERVICE_SECRET in x-platform-service-token, direct
/// private peer, no proxy-forwarded headers. Env unset = refused.
fn assert_platform_token(headers: &HeaderMap, peer: Option<SocketAddr>) -> Result<(), ApiError> {
    let expected = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    assert_platform_token_with(headers, peer, &expected)
}
fn assert_platform_token_with(
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    expected: &str,
) -> Result<(), ApiError> {
    let forwarded = headers.keys().any(|k| {
        let k = k.as_str();
        k.starts_with("x-forwarded-") || k == "forwarded"
    });
    let ok = !expected.is_empty()
        && !forwarded
        && header(headers, "x-platform-service-token").is_some_and(|p| secret_matches(p, expected))
        && peer.is_some_and(|a| is_private_ip(&a.ip().to_string()));
    if ok {
        Ok(())
    } else {
        Err(ApiError::unauthorized("Invalid platform service token"))
    }
}
/// Node isInternalRequest: x-internal-secret + private peer.
fn assert_internal(headers: &HeaderMap, peer: Option<SocketAddr>) -> Result<(), ApiError> {
    let expected = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    let ok = !expected.is_empty()
        && header(headers, "x-internal-secret").is_some_and(|p| secret_matches(p, &expected))
        && peer.is_some_and(|a| is_private_ip(&a.ip().to_string()));
    if ok {
        Ok(())
    } else {
        Err(ApiError::unauthorized(
            "swu-ingest requires the internal shared secret from a private peer",
        ))
    }
}

/// Platform push after a console feature toggle / plan write
/// (proxy::push_entitlement_refresh, 5s caller timeout): await
/// the registry re-fetch so `refreshed: true` means the snapshot
/// already carries the toggle. 503 = sync not configured, 502 =
/// platform fetch failed/timed out (last-known-good kept; the
/// 60s poll remains the fallback).
pub async fn refresh(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    refresh_response(&s.registry).await
}

async fn refresh_response(registry: &crate::tenant_middleware::TenantRegistry) -> HandlerResult {
    use crate::tenant_middleware::RegistryRefreshError;
    match registry
        .refresh_now(std::time::Duration::from_millis(4_500))
        .await
    {
        Ok(status) => Ok(Json(json!({
            "refreshed": true,
            "tenants": status.tenants,
            "changed": status.changed,
            "lastRefreshAt": repo::rfc3339(status.last_refresh_at_ms / 1000),
        }))),
        Err(RegistryRefreshError::NotConfigured) => Err(ApiError::service_unavailable(
            "tenant registry sync is not configured (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)",
        )),
        Err(RegistryRefreshError::Failed(e)) => Err(ApiError::bad_gateway(format!(
            "tenant registry refresh failed: {e}"
        ))),
        Err(RegistryRefreshError::Timeout) => Err(ApiError::bad_gateway(
            "tenant registry refresh timed out; the poll will still apply it",
        )),
    }
}

pub async fn internal_usage(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<InternalUsageQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    let (Some(tenant_raw), Some(_slug)) = (
        q.tenant_id.clone().filter(|v| !v.is_empty()),
        q.slug.clone().filter(|v| !v.is_empty()),
    ) else {
        return Err(ApiError::bad("tenantId and slug are required"));
    };
    let t: Uuid = tenant_raw
        .parse()
        .map_err(|_| ApiError::bad("tenantId must be a UUID"))?;
    let window = if q.from.is_some() || q.to.is_some() {
        let (Some(from_raw), Some(to_raw)) = (&q.from, &q.to) else {
            return Err(ApiError::bad("from and to must be provided together"));
        };
        let (Some(from), Some(to)) = (repo::parse_instant(from_raw), repo::parse_instant(to_raw))
        else {
            return Err(ApiError::bad("from and to must be valid ISO dates"));
        };
        if from >= to {
            return Err(ApiError::bad("from must be before to"));
        }
        Some((from, to))
    } else {
        None
    };
    // No registry record for the explicit tenant in state:
    // limits/planName/accessState cannot be resolved (gap) —
    // counts are real SQL for the supplied tenant.
    let snap = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::usage_snapshot(conn, t, window, &[], None, "full").await })
    })
    .await?;
    let mut out = json!({
        "tenantId": tenant_raw,
        "capturedAt": repo::rfc3339(repo::now_sec()),
    });
    if let (Some((from, to)), Some(o)) = (window, out.as_object_mut()) {
        o.insert(
            "window".into(),
            json!({"from": repo::rfc3339(from), "to": repo::rfc3339(to)}),
        );
    }
    if let (Some(o), Some(snap_o)) = (out.as_object_mut(), snap.as_object()) {
        for (k, v) in snap_o {
            o.insert(k.clone(), v.clone());
        }
    }
    Ok(Json(out))
}

fn require_media_tenant(q: &InternalMediaQuery) -> Result<Uuid, ApiError> {
    let (Some(tenant_raw), Some(_)) = (
        q.tenant_id.clone().filter(|v| !v.is_empty()),
        q.slug.clone().filter(|v| !v.is_empty()),
    ) else {
        return Err(ApiError::bad("tenantId and slug are required"));
    };
    tenant_raw
        .parse()
        .map_err(|_| ApiError::bad("tenantId must be a UUID"))
}
fn rw() -> TxOptions {
    TxOptions::default()
}

/// One media row + attachment count (media module shape).
async fn internal_media_row(
    s: &EntitlementsState,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let id = id.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j,
                     (SELECT COUNT(*)::int FROM "MediaAttachment" a
                      WHERE a.tenant_id=$1::uuid AND a."mediaId"=m.id) AS n
                   FROM "Media" m
                   WHERE m.tenant_id=$1::uuid AND m.id=$2"#,
                repo::MEDIA_JSON
            );
            let r: Option<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|(mut j, n)| {
                j["_count"] = json!({"attachments": n});
                j
            }))
        })
    })
    .await
}

pub async fn internal_media_list(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    let t = require_media_tenant(&q)?;
    let page = q
        .page
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(1)
        .max(1);
    let per = q
        .per_page
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(24)
        .clamp(1, 100);
    let search = q.q.as_deref().filter(|x| !x.is_empty()).map(|x| {
        format!(
            "%{}%",
            x.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        )
    });
    let type_prefix = match q.media_type.as_deref() {
        Some(x @ ("image" | "video" | "audio")) => Some(format!("{x}/")),
        _ => None,
    };
    let folder = q.folder.clone().filter(|f| !f.is_empty());
    let category = q
        .category
        .clone()
        .filter(|c| matches!(c.as_str(), "products" | "branding" | "inbox"));
    let general = q.category.as_deref() == Some("general");
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j, count(*) OVER() AS total
                   FROM "Media" m WHERE m.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR m.filename ILIKE $2 ESCAPE '\')
                     AND ($3::text IS NULL OR starts_with(m."mimeType",$3))
                     AND ($4::text IS NULL OR m.folder=$4
                          OR starts_with(m.folder,$4 || '/'))
                     AND ($5::text IS NULL OR m.folder=$5
                          OR starts_with(m.folder,$5 || '/'))
                     AND (NOT $6 OR NOT (m.folder IN ('products','branding','inbox')
                          OR starts_with(m.folder,'products/')
                          OR starts_with(m.folder,'branding/')
                          OR starts_with(m.folder,'inbox/')))
                   ORDER BY m."createdAt" DESC, m.id DESC
                   LIMIT $7 OFFSET $8"#,
                repo::MEDIA_JSON
            );
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&search)
                .bind(&type_prefix)
                .bind(&folder)
                .bind(&category)
                .bind(general)
                .bind(per)
                .bind((page - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>(json!({
                "data": rows.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                "meta": {"total": total, "page": page, "perPage": per,
                         "totalPages": (total + per - 1) / per},
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn internal_media_folders(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    let t = require_media_tenant(&q)?;
    let (paths, counts): (Vec<String>, Vec<(String, i64)>) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let p: Vec<(String,)> =
                sqlx::query_as(r#"SELECT path FROM "MediaFolder" WHERE tenant_id=$1::uuid"#)
                    .bind(t)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            let c: Vec<(String, i64)> = sqlx::query_as(
                r#"SELECT folder, COUNT(*)::bigint FROM "Media"
                       WHERE tenant_id=$1::uuid GROUP BY folder"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((p.into_iter().map(|x| x.0).collect(), c))
        })
    })
    .await?;
    let builtin = ["products", "branding", "inbox"];
    let mut all: std::collections::BTreeSet<String> =
        builtin.iter().map(|x| x.to_string()).collect();
    all.extend(paths);
    all.extend(counts.iter().map(|c| c.0.clone()));
    let ancestors: Vec<String> = all
        .iter()
        .flat_map(|p| {
            let parts: Vec<&str> = p.split('/').collect();
            (1..parts.len())
                .map(|i| parts[..i].join("/"))
                .collect::<Vec<_>>()
        })
        .collect();
    all.extend(ancestors);
    all.remove("");
    let folders: Vec<Value> = all
        .iter()
        .map(|path| {
            let parts: Vec<&str> = path.split('/').collect();
            let (mut direct, mut total) = (0i64, 0i64);
            for (folder, count) in &counts {
                if folder == path {
                    direct += count;
                    total += count;
                } else if folder.starts_with(&format!("{path}/")) {
                    total += count;
                }
            }
            json!({"path": path, "name": parts[parts.len() - 1],
                "parent": if parts.len() > 1 { parts[..parts.len() - 1].join("/") } else { String::new() },
                "depth": parts.len(),
                "builtin": parts.len() == 1 && builtin.contains(&path.as_str()),
                "fileCount": direct, "totalCount": total})
        })
        .collect();
    let root = counts
        .iter()
        .find(|c| c.0.is_empty())
        .map(|c| c.1)
        .unwrap_or(0);
    Ok(Json(json!({"folders": folders, "rootFileCount": root})))
}

pub async fn internal_media_detail(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    let t = require_media_tenant(&q)?;
    let row = internal_media_row(&s, t, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("Media not found"))?;
    Ok(Json(row))
}

pub async fn internal_media_content(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
) -> Result<axum::response::Response, ApiError> {
    use axum::http::header;
    use axum::response::IntoResponse;
    assert_platform_token(&headers, Some(peer))?;
    let t = require_media_tenant(&q)?;
    let media = internal_media_row(&s, t, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("Media not found"))?;
    let key = media["filename"].as_str().unwrap_or_default().to_string();
    let storage = s.storage.as_ref().ok_or_else(|| {
        ApiError::not_implemented(
            "not yet ported (internal media content: media storage seam not wired)",
        )
    })?;
    let bytes = storage
        .get(t, &key)
        .await
        .map_err(|_| ApiError::not_found("Media not found"))?;
    let mime = media["mimeType"]
        .as_str()
        .unwrap_or("application/octet-stream")
        .to_string();
    let leaf = key.rsplit('/').next().unwrap_or("file").replace('"', "");
    Ok((
        axum::http::StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (
                header::CONTENT_DISPOSITION,
                format!("inline; filename=\"{leaf}\""),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (header::CACHE_CONTROL, "private, max-age=900".to_string()),
        ],
        bytes,
    )
        .into_response())
}

pub async fn internal_media_move(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
    Json(d): Json<MediaMove>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    let t = require_media_tenant(&q)?;
    if d.folder.as_deref().is_none_or(|f| f.chars().count() > 200) {
        return Err(ApiError::bad("folder must be a string"));
    }
    let folder = ecomate_domain::media::normalize_folder(d.folder.as_deref())
        .map_err(|e| ApiError::bad(e.to_string()))?;
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Media" m SET folder=$3,"updatedAt"=now()
                   WHERE m.tenant_id=$1::uuid AND m.id=$2
                   RETURNING {} AS j"#,
                repo::MEDIA_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&folder)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(
        row.map(|r| r.0)
            .ok_or_else(|| ApiError::not_found("Media not found"))?,
    ))
}

pub async fn internal_media_rename(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
    Json(d): Json<MediaRename>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    let t = require_media_tenant(&q)?;
    if d.filename
        .as_deref()
        .is_none_or(|f| f.is_empty() || f.chars().count() > 255)
    {
        return Err(ApiError::bad("filename must be a string"));
    }
    let media = internal_media_row(&s, t, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("Media not found"))?;
    if media["_count"]["attachments"].as_u64().unwrap_or(0) > 0 {
        return Err(ApiError::conflict(
            "Media is attached — detach it before renaming, or change its display label instead",
        ));
    }
    let old_key = media["filename"].as_str().unwrap_or_default().to_string();
    let old_base = old_key.rsplit('/').next().unwrap_or("").to_string();
    let ext = old_base
        .rfind('.')
        .map(|i| old_base[i..].to_string())
        .unwrap_or_default();
    let name = d.filename.unwrap_or_default().trim().to_string();
    if name.contains('/') || name.contains('\\') {
        return Err(ApiError::bad("A file name cannot contain a path"));
    }
    if !ext.is_empty() && !name.to_lowercase().ends_with(&ext.to_lowercase()) {
        return Err(ApiError::bad(format!(
            "File name must keep its \"{ext}\" extension"
        )));
    }
    let clean: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "_. -".contains(*c))
        .collect::<String>()
        .trim()
        .chars()
        .take(100)
        .collect();
    if clean.is_empty() || clean == old_base {
        return Err(ApiError::bad("Enter a different file name"));
    }
    let prefix = old_key
        .rfind('/')
        .map(|i| old_key[..=i].to_string())
        .unwrap_or_default();
    let storage = s.storage.as_ref().ok_or_else(|| {
        ApiError::not_implemented(
            "not yet ported (internal media rename: media storage seam not wired)",
        )
    })?;
    let new_key = storage
        .rename(t, &old_key, &format!("{prefix}{clean}"))
        .await
        .map_err(ApiError::bad)?;
    let old_url = media["url"].as_str().unwrap_or_default().to_string();
    let new_url = if old_url.contains("/api/files?") {
        format!("/api/files?key={}", new_key.replace('/', "%2F"))
    } else if old_url.contains(&old_key) {
        old_url.replace(&old_key, &new_key)
    } else {
        return Err(ApiError::bad("Could not rename this file"));
    };
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Media" m SET filename=$3,url=$4,"updatedAt"=now()
                   WHERE m.tenant_id=$1::uuid AND m.id=$2
                   RETURNING {} AS j"#,
                repo::MEDIA_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&new_key)
                .bind(&new_url)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(
        row.map(|r| r.0)
            .ok_or_else(|| ApiError::not_found("Media not found"))?,
    ))
}

pub async fn internal_media_remove(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    let t = require_media_tenant(&q)?;
    let media = internal_media_row(&s, t, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("Media not found"))?;
    let n = media["_count"]["attachments"].as_u64().unwrap_or(0);
    let force = matches!(q.force.as_deref(), Some("true" | "1"));
    if !force && n > 0 {
        return Err(ApiError::conflict(format!(
            "Media is attached to {n} item(s). Detach first or pass ?force=true."
        )));
    }
    let key = media["filename"].as_str().unwrap_or_default().to_string();
    let storage = s.storage.as_ref().ok_or_else(|| {
        ApiError::not_implemented(
            "not yet ported (internal media remove: media storage seam not wired)",
        )
    })?;
    if let Err(e) = storage.delete(t, &key).await {
        tracing::warn!(error = %e, "storage delete failed (Node logs and continues)");
    }
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(r#"DELETE FROM "Media" WHERE tenant_id=$1::uuid AND id=$2"#)
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Media deleted"})))
}

pub async fn swu_ingest(
    State(s): State<EntitlementsState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(d): Json<SwuIngest>,
) -> HandlerResult {
    assert_internal(&headers, Some(peer))?;
    let t: Uuid = d
        .tenant_id
        .as_deref()
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| ApiError::bad("tenantId must be a UUID"))?;
    let today = repo::dhaka_date_string(repo::now_sec());
    let date = d.date.clone().unwrap_or_else(|| today.clone());
    let valid_date = date.len() == 10
        && date.chars().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == '-'
            } else {
                c.is_ascii_digit()
            }
        });
    if !valid_date {
        return Err(ApiError::bad("date must match /^\\d{4}-\\d{2}-\\d{2}$/"));
    }
    if date > today {
        return Err(ApiError::bad("date must not be in the future"));
    }
    let counters = d
        .counters
        .clone()
        .filter(Value::is_object)
        .ok_or_else(|| ApiError::bad("counters must be an object"))?;
    // Node recordBatch whitelist + record(): floor, integer > 0.
    let fields = [
        "renders",
        "missHeavy",
        "missMedium",
        "missLight",
        "apiCalls",
        "enumUnits",
    ];
    let mut c = [0i64; 6];
    for (i, f) in fields.iter().enumerate() {
        if let Some(v) = counters.get(f).and_then(Value::as_f64) {
            let units = v.floor() as i64;
            if units > 0 {
                c[i] = units;
            }
        }
    }
    if c.iter().any(|v| *v > 0) {
        // Direct increment-upsert (Node: in-memory bucket + 60s
        // flush; same persisted counts, no lag — COVERAGE.md).
        with_tenant(&s.db, t, TxOptions::default(), |conn| {
            Box::pin(async move { repo::swu_upsert(conn, t, &date, c).await })
        })
        .await?;
    }
    Ok(Json(json!({"accepted": true, "pendingBuckets": 0})))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::tenant_middleware::{RegistrySnapshot, TenantRegistry};

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                axum::http::HeaderName::from_bytes(k.as_bytes()).expect("name"),
                v.parse().expect("value"),
            );
        }
        h
    }
    fn peer(ip: &str) -> Option<SocketAddr> {
        Some(format!("{ip}:1234").parse().expect("peer"))
    }

    #[test]
    fn platform_token_parity() {
        let good = headers(&[("x-platform-service-token", "s3cret")]);
        // Direct private peer + exact token: allowed.
        assert!(assert_platform_token_with(&good, peer("172.20.0.5"), "s3cret").is_ok());
        // Wrong token, public peer, missing peer: refused.
        assert!(assert_platform_token_with(&good, peer("172.20.0.5"), "other").is_err());
        assert!(assert_platform_token_with(&good, peer("203.0.113.9"), "s3cret").is_err());
        assert!(assert_platform_token_with(&good, None, "s3cret").is_err());
        // Env unset (empty expected) fails closed even if the
        // caller sends an empty token.
        let empty = headers(&[("x-platform-service-token", "")]);
        assert!(assert_platform_token_with(&empty, peer("172.20.0.5"), "").is_err());
        // Proxy-forwarded request is not a direct platform call.
        let fwd = headers(&[
            ("x-platform-service-token", "s3cret"),
            ("x-forwarded-for", "203.0.113.9"),
        ]);
        assert!(assert_platform_token_with(&fwd, peer("172.20.0.5"), "s3cret").is_err());
        // Internal-secret header is not a substitute on this leg.
        let internal = headers(&[("x-internal-secret", "s3cret")]);
        assert!(assert_platform_token_with(&internal, peer("172.20.0.5"), "s3cret").is_err());
    }

    #[tokio::test]
    async fn refresh_response_not_configured_is_503() {
        let registry = TenantRegistry::default();
        let err = refresh_response(&registry).await.expect_err("503");
        assert_eq!(err.0.status, 503);
    }

    #[tokio::test]
    async fn refresh_response_reports_swapped_snapshot() {
        let registry = TenantRegistry::default();
        registry.mark_poller_alive();
        let poller = registry.clone();
        tokio::spawn(async move {
            poller.refresh_requested().await;
            let seq = poller.begin_refresh();
            poller.replace(RegistrySnapshot::from_records(
                vec![TenantRecord {
                    id: "t-1".into(),
                    slug: "zammam".into(),
                    status: "ACTIVE".into(),
                    features: Some(vec!["storefront".into()]),
                    ..Default::default()
                }],
                None,
            ));
            poller.complete_refresh(seq, true, None);
        });
        let Json(body) = refresh_response(&registry).await.expect("refresh");
        assert_eq!(body["refreshed"], true);
        assert_eq!(body["tenants"], 1);
        assert_eq!(body["changed"], true);
        assert!(
            body["lastRefreshAt"]
                .as_str()
                .is_some_and(|s| s.ends_with('Z'))
        );
    }
}
