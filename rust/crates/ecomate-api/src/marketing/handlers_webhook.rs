//! Meta webhook intake (wave 23): GET subscribe verify + POST
//! HMAC-over-raw-body event intake, fail-closed, 10-min dedupe,
//! raw store. Node: marketing-webhooks.controller.ts. Exact
//! WEBHOOK_*_SETTING key values were behind a GitHub 429 hard
//! stop — candidate keys below; absent = fail-closed exactly as
//! Node. Secrets never logged/returned. Wave 25: after intake,
//! a marketing sync job is enqueued via the shared producer
//! seam (MarketingState.sync_enqueue) when wired.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ecomate_db::with_tenant;
use ecomate_integrations::webhook::{timing_safe_equal_text, verify_hmac_sha256_hex};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{MarketingState, ro, rw, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

// ── Meta webhook ────────────────────────────────────────────────
const VERIFY_KEYS: [&str; 3] = [
    "marketing_webhook_verify_token",
    "marketing_verify_token",
    "webhook_verify_token",
];
const SECRET_KEYS: [&str; 3] = [
    "marketing_webhook_app_secret",
    "marketing_app_secret",
    "webhook_app_secret",
];
/// Setting value -> secret string (plain, JSON string, or
/// {value:...}); never logged.
pub(super) fn secret_of(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => {
            let parsed: Option<Value> = serde_json::from_str(s).ok();
            match parsed {
                Some(Value::String(inner)) => Some(inner),
                _ => Some(s.clone()),
            }
        }
        Value::Object(o) => o.get("value").and_then(Value::as_str).map(str::to_string),
        _ => None,
    }
}
async fn setting_secret(
    s: &MarketingState,
    t: Uuid,
    keys: &[&str],
) -> Result<Option<String>, ApiError> {
    let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, Value)> = sqlx::query_as(
                "SELECT key, value FROM \"SystemSetting\" \
                 WHERE tenant_id=$1::uuid AND key = ANY($2)",
            )
            .bind(t)
            .bind(&keys)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            for k in &keys {
                if let Some((_, v)) = rows.iter().find(|(rk, _)| rk == k)
                    && let Some(secret) = secret_of(v).filter(|x| !x.is_empty())
                {
                    return Ok::<_, ApiError>(Some(secret));
                }
            }
            Ok(None)
        })
    })
    .await
}

#[derive(Debug, Default, Deserialize)]
pub struct HubQuery {
    #[serde(rename = "hub.mode")]
    mode: Option<String>,
    #[serde(rename = "hub.verify_token")]
    verify_token: Option<String>,
    #[serde(rename = "hub.challenge")]
    challenge: Option<String>,
}

/// GET /api/marketing/webhooks/meta — subscribe echo, else
/// Node Conflict 'Verification failed'. Fail-closed.
pub async fn webhook_verify(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<HubQuery>,
) -> Response {
    let Ok(t) = tenant(&ctx) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({"message": "Verification failed"})),
        )
            .into_response();
    };
    let expected = setting_secret(&s, t, &VERIFY_KEYS).await.ok().flatten();
    let ok = q.mode.as_deref() == Some("subscribe")
        && expected
            .as_deref()
            .map(|e| {
                !e.is_empty() && timing_safe_equal_text(q.verify_token.as_deref().unwrap_or(""), e)
            })
            .unwrap_or(false);
    if ok {
        (StatusCode::OK, q.challenge.unwrap_or_default()).into_response()
    } else {
        (
            StatusCode::CONFLICT,
            Json(json!({"message": "Verification failed"})),
        )
            .into_response()
    }
}

/// POST /api/marketing/webhooks/meta — HMAC over raw body,
/// fail-closed 401; 10-min identical-payload dedupe; raw store;
/// then marketing sync enqueue via seam when wired. Enqueue
/// failure is logged, intake still 200 (raw payload stored;
/// scheduled sync-all sweep is the backstop — returning 5xx
/// would make Meta retry into the dedupe branch). Duplicate
/// deliveries also enqueue: jobId coalesces per tenant/object
/// while pending, so a retry after a failed enqueue heals.
pub async fn webhook_event(
    State(s): State<MarketingState>,
    ctx: Ctx,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let unauthorized = || {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({"message": "Invalid signature"})),
        )
            .into_response()
    };
    let Ok(t) = tenant(&ctx) else {
        return unauthorized();
    };
    let secret = setting_secret(&s, t, &SECRET_KEYS).await.ok().flatten();
    let Some(secret) = secret else {
        return unauthorized();
    };
    let provided = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("sha256="));
    if verify_hmac_sha256_hex(&secret, &[&body], provided).is_err() {
        return unauthorized();
    }
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let object_id = payload
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let object_type = payload
        .get("object")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let fingerprint = payload.clone();
    let (enqueue_type, enqueue_id) = (object_type.clone(), object_id.clone());
    let result = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let recent: Vec<(Value,)> = sqlx::query_as(
                "SELECT \"payloadJson\" FROM \"MarketingRawPayload\" \
                 WHERE tenant_id=$1::uuid \
                   AND ($2::text IS NULL OR \"objectId\"=$2) \
                   AND \"createdAt\" >= now() - interval '10 minutes'",
            )
            .bind(t)
            .bind(object_id.as_deref())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if recent.iter().any(|(p,)| *p == fingerprint) {
                return Ok::<_, ApiError>(json!({"received": true, "duplicate": true}));
            }
            sqlx::query(
                "INSERT INTO \"MarketingRawPayload\" \
                 (id, tenant_id, provider, endpoint, \"objectType\", \
                  \"objectId\", \"payloadJson\", \"createdAt\", \"updatedAt\") \
                 VALUES (gen_random_uuid(), $1::uuid, 'facebook', 'webhook', \
                         $2, $3, $4, now(), now())",
            )
            .bind(t)
            .bind(&object_type)
            .bind(object_id.as_deref())
            .bind(&payload)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok(json!({"received": true}))
        })
    })
    .await;
    match result {
        Ok(v) => {
            if let Some(seam) = s.sync_enqueue.as_ref().filter(|e| e.supports_job_enqueue()) {
                // Tenant-wide sync-all (processor dispatch is on
                // payload type; account-level ad_account/page
                // mapping stays a named gap — no guessed ids).
                let job_id = format!(
                    "marketing-webhook:{}:{}:{}",
                    t,
                    enqueue_type,
                    enqueue_id.as_deref().unwrap_or("unknown")
                );
                if let Err(error) = seam
                    .enqueue_job(
                        t,
                        "marketing",
                        "sync-all",
                        json!({"type": "sync-all", "objectType": enqueue_type,
                               "objectId": enqueue_id}),
                        &job_id,
                    )
                    .await
                {
                    tracing::warn!(tenant = %t, %error,
                        "marketing webhook sync enqueue failed; raw payload stored, sweep backstop");
                }
            }
            (StatusCode::OK, Json(v)).into_response()
        }
        Err(e) => e.into_response(),
    }
}
