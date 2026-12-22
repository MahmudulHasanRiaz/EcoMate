//! Entitlements handlers. Snapshot legs read TenantContext.record
//! (features/limits/quota/blockedAreas); fields the record does
//! not carry (planName, trustedPostpaid object, full snapshot,
//! registry-sync status) are named gaps in COVERAGE.md, never
//! invented. Internal legs: PlatformServiceTokenGuard fail-closed
//! (env token timing-safe + no forwarded headers + private peer).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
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
fn features(record: &TenantRecord) -> Value {
    match &record.features {
        Some(f) => json!(f),
        None => json!([]),
    }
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
    // Snapshot fields available on TenantRecord; Node getSnapshot()
    // full shape (plan/effectivePricing/subscription dates) is not
    // carried by the record — gap, COVERAGE.md.
    Ok(Json(json!({
        "id": record.id,
        "slug": record.slug,
        "name": record.name,
        "status": record.status,
        "isSystem": record.is_system,
        "planName": Value::Null,
        "features": features(&record),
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
        // planName not carried by TenantRecord (gap).
        "planName": Value::Null,
        "features": features(&record),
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
    let forwarded = headers.keys().any(|k| {
        let k = k.as_str();
        k.starts_with("x-forwarded-") || k == "forwarded"
    });
    let ok = !expected.is_empty()
        && !forwarded
        && header(headers, "x-platform-service-token")
            .is_some_and(|p| secret_matches(p, &expected))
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

pub async fn refresh(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    // Registry sync service is not in EntitlementsState; refusing
    // to fake {refreshed, ...status}.
    Err(ApiError::not_implemented(
        "not yet ported (wave 10: entitlements refresh — TenantRegistrySyncService not in state)",
    ))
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
fn media_not_yet(leg: &str) -> ApiError {
    // MediaService operator legs + storage binary are not in lane
    // evidence (media module itself is still 501); guard + tenant
    // validation above are real, the leg is honest 501.
    ApiError::not_implemented(format!(
        "not yet ported (wave 10: internal media {leg} — MediaService operator/storage leg)"
    ))
}

pub async fn internal_media_list(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    require_media_tenant(&q)?;
    Err(media_not_yet("list"))
}
pub async fn internal_media_folders(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    require_media_tenant(&q)?;
    Err(media_not_yet("folders"))
}
pub async fn internal_media_detail(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(_id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    require_media_tenant(&q)?;
    Err(media_not_yet("detail"))
}
pub async fn internal_media_content(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(_id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    require_media_tenant(&q)?;
    Err(media_not_yet("content"))
}
pub async fn internal_media_move(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(_id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
    Json(d): Json<MediaMove>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    require_media_tenant(&q)?;
    if d.folder.as_deref().is_none_or(|f| f.chars().count() > 200) {
        return Err(ApiError::bad("folder must be a string"));
    }
    Err(media_not_yet("move"))
}
pub async fn internal_media_rename(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(_id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
    Json(d): Json<MediaRename>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    require_media_tenant(&q)?;
    if d.filename
        .as_deref()
        .is_none_or(|f| f.is_empty() || f.chars().count() > 255)
    {
        return Err(ApiError::bad("filename must be a string"));
    }
    Err(media_not_yet("rename"))
}
pub async fn internal_media_remove(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(_id): Path<String>,
    Query(q): Query<InternalMediaQuery>,
) -> HandlerResult {
    assert_platform_token(&headers, Some(peer))?;
    require_media_tenant(&q)?;
    Err(media_not_yet("remove"))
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
