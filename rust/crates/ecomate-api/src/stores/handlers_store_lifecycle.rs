//! Wave 23 store lifecycle (Node stores.service reconnect /
//! ensureStoreWebhooks / webhook-health service / product-sync
//! overrides): reconnect + webhook-secret ensure persist ONLY via
//! cipher seam (None = honest conditional 501, never plaintext);
//! provider webhook registration via integrations
//! StoreProvider::ensure_webhooks (wave 25). Secrets never returned.

use axum::Json;
use axum::extract::{Path, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult, RotateCredentialsDto};
use super::handlers::{StoresState, assert_enabled, ro, rw, tenant, uuid};
use super::handlers_ops::Ctx;
use super::handlers_provider::load_store_secrets;
use super::repo;

/// 64-hex secret (Node randomBytes(32).hex shape; uuid v4 entropy).
fn new_secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Latest decrypted credentials or {} (best-effort like Node
/// preservedCredentials: corrupt blob must not fail rotation).
fn current_secrets(s: &StoresState, blob: Option<String>) -> Value {
    blob.filter(|b| !b.is_empty())
        .and_then(|b| s.cipher.as_ref().and_then(|c| c.decrypt(&b).ok()))
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

async fn store_and_blob(
    s: &StoresState,
    t: Uuid,
    id: Uuid,
) -> Result<(Value, Option<String>), ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let store = repo::require_store(conn, t, id).await?;
            let row: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT "credentialsEnc" FROM "StoreCredential"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                   ORDER BY "createdAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((store, row.and_then(|r| r.0)))
        })
    })
    .await
}

async fn insert_credential(
    s: &StoresState,
    t: Uuid,
    id: Uuid,
    credentials: &Value,
) -> Result<(), ApiError> {
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential encrypt seam not wired"))?;
    let enc = cipher
        .encrypt(credentials)
        .map_err(|_| ApiError(ecomate_core::error::HttpError::internal()))?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "StoreCredential" (id, tenant_id, "storeId",
                     "credentialsEnc", "rotatedAt", "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,now(),now(),now())"#,
            )
            .bind(t)
            .bind(id)
            .bind(enc)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

/// Node preservedCredentials: supplied webhookSecret wins, stored
/// carries forward, Woo with none gets one generated.
/// Returns (credentials, secret_changed).
pub(super) fn preserved(kind: &str, incoming: &Value, current: &Value) -> (Value, bool) {
    let incoming_secret = incoming
        .get("webhookSecret")
        .and_then(Value::as_str)
        .unwrap_or("");
    let previous = current
        .get("webhookSecret")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !incoming_secret.is_empty() {
        return (incoming.clone(), incoming_secret != previous);
    }
    let mut out = incoming.clone();
    if !out.is_object() {
        out = json!({});
    }
    if !previous.is_empty() {
        if let Some(o) = out.as_object_mut() {
            o.insert("webhookSecret".into(), json!(previous));
        }
        return (out, false);
    }
    if kind == "WOOCOMMERCE" {
        if let Some(o) = out.as_object_mut() {
            o.insert("webhookSecret".into(), json!(new_secret()));
        }
        return (out, true);
    }
    (out, false)
}

/// POST /api/stores/{id}/reconnect {credentials} — re-auth on the
/// retained row: preserved secret, credential row via cipher seam,
/// status PENDING + lastError cleared. Platform binding flip +
/// webhook force-recreate are best-effort in Node (named gaps).
pub(crate) async fn reconnect(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Json(dto): Json<RotateCredentialsDto>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    if s.cipher.is_none() {
        return Err(ApiError::not_implemented(
            "credential encrypt seam not wired",
        ));
    }
    let (store, blob) = store_and_blob(&s, t, id).await?;
    let kind = store.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "NATIVE" {
        return Err(ApiError::bad("NATIVE store cannot be reconnected (BR-20)"));
    }
    let current = current_secrets(&s, blob);
    let (credentials, _secret_changed) = preserved(kind, &dto.credentials, &current);
    insert_credential(&s, t, id, &credentials).await?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let row: (Value,) = sqlx::query_as(
                r#"UPDATE "Store" SET status='PENDING', "lastError"=NULL,
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("Store")"#,
            )
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

fn callback_base() -> Result<String, ApiError> {
    let base = std::env::var("PUBLIC_API_BASE_URL")
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/')
        .to_string();
    if !base.to_lowercase().starts_with("https://") {
        return Err(ApiError::bad(
            "Webhook callback base URL is not configured (PUBLIC_API_BASE_URL must be an https:// URL)",
        ));
    }
    Ok(base)
}

/// POST /api/stores/{id}/webhooks/ensure — Woo webhook-secret
/// ensure (generate+persist via cipher when absent; Shopify never
/// generates, Node matrix), then provider registration via
/// StoreProvider::ensure_webhooks against our intake callback.
/// CUSTOM registers on the bridge (no secret generation — the
/// operator-supplied webhookSecret is the agreement, Node).
/// Provider failure = bad-request with redacted provider message
/// (probe_store pattern); secret never returned/logged.
pub(crate) async fn webhooks_ensure(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let (store, blob) = store_and_blob(&s, t, id).await?;
    let kind = store.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "NATIVE" {
        return Err(ApiError::bad(
            "NATIVE store has no provider webhooks (BR-20)",
        ));
    }
    if kind == "WOOCOMMERCE" {
        let current = current_secrets(&s, blob.clone());
        let has_secret = current
            .get("webhookSecret")
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty());
        if !has_secret {
            // Stored blob we cannot decrypt: generating would drop
            // connection credentials — fail honest instead.
            if blob.as_deref().is_some_and(|b| !b.is_empty()) && s.cipher.is_none() {
                return Err(ApiError::not_implemented(
                    "credential decrypt seam not wired",
                ));
            }
            let mut merged = current;
            if let Some(o) = merged.as_object_mut() {
                o.insert("webhookSecret".into(), json!(new_secret()));
            }
            insert_credential(&s, t, id, &merged).await?;
        }
    }
    let slug = match kind {
        "SHOPIFY" => "shopify",
        "WOOCOMMERCE" => "woocommerce",
        "CUSTOM" => "custom",
        other => return Err(ApiError::bad(format!("Unknown store kind: {other}"))),
    };
    // Reload after secret-ensure so a just-generated Woo secret is
    // the one registered; stored blob without cipher = 501 there.
    let (store, secrets) = load_store_secrets(&s, t, id, None).await?;
    let settings = store.get("settings").cloned().unwrap_or_else(|| json!({}));
    let req = ecomate_integrations::outbound::store_write::WebhookEnsure {
        callback_url: format!("{}/api/webhooks/stores/{slug}/{id}", callback_base()?),
        secret: secrets.get("webhookSecret").map(str::to_string),
    };
    use ecomate_integrations::outbound::store::{ShopifyStore, StoreProvider, WooStore};
    use ecomate_integrations::outbound::store_custom::CustomBridgeStore;
    let result = match kind {
        "SHOPIFY" => {
            ShopifyStore::new()
                .ensure_webhooks(&secrets, &settings, &req)
                .await
        }
        "CUSTOM" => {
            CustomBridgeStore::new()
                .ensure_webhooks(&secrets, &settings, &req)
                .await
        }
        _ => {
            WooStore::new()
                .ensure_webhooks(&secrets, &settings, &req)
                .await
        }
    }
    .map_err(|e| ApiError::bad(e.0))?;
    let mut out = result;
    if let Some(o) = out.as_object_mut() {
        o.insert("storeId".into(), json!(id.to_string()));
        o.insert("kind".into(), json!(kind));
    }
    Ok(Json(out))
}

/// GET /api/stores/{id}/webhooks/health — stored-data summary
/// (Node StoreWebhookHealthService.shapeHealth + alert issue
/// upsert on trigger; evaluateAndAlert never fails the read).
pub(crate) async fn webhooks_health(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let store_uuid = uuid(&id)?;
    let sid = id.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let store = repo::require_store(conn, t, store_uuid)
                .await
                .map_err(|_| ApiError::not_found(format!("Store {sid} not found")))?;
            let counts: (i64, i64, i64, i64, i64, i64, i64, i64) = sqlx::query_as(
                r#"SELECT
                  (SELECT count(*) FROM "StoreWebhookDelivery"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND "firstSeenAt" >= now() - interval '1 hour'),
                  (SELECT count(*) FROM "StoreWebhookDelivery"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND "firstSeenAt" >= now() - interval '24 hours'),
                  (SELECT coalesce(sum("createdCount"),0) FROM "SyncRun"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND scope='ORDER_INGEST'
                      AND "startedAt" >= now() - interval '1 hour'),
                  (SELECT coalesce(sum("updatedCount"),0) FROM "SyncRun"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND scope='ORDER_INGEST'
                      AND "startedAt" >= now() - interval '1 hour'),
                  (SELECT coalesce(sum("skippedCount"),0) FROM "SyncRun"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND scope='ORDER_INGEST'
                      AND "startedAt" >= now() - interval '1 hour'),
                  (SELECT coalesce(sum("failedCount"),0) FROM "SyncRun"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND scope='ORDER_INGEST'
                      AND "startedAt" >= now() - interval '1 hour'),
                  (SELECT count(*) FROM "StoreWebhookFailure"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND status='OPEN'
                      AND "lastSeenAt" >= now() - interval '24 hours'),
                  (SELECT count(*) FROM "StoreSyncIssue"
                    WHERE tenant_id=$1::uuid AND "storeId"=$2
                      AND status='OPEN' AND code IN
                      ('ORDER_INGEST_FAILED','ORDER_RECONCILE_FAILED',
                       'ORDER_RECONCILE_AT_LIMIT','WEBHOOK_FAILURE_RATE_HIGH'))"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let last_delivery: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(d) FROM "StoreWebhookDelivery" d
                   WHERE d.tenant_id=$1::uuid AND d."storeId"=$2
                   ORDER BY d."firstSeenAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let last_run: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(r) FROM "SyncRun" r
                   WHERE r.tenant_id=$1::uuid AND r."storeId"=$2
                     AND r.scope='ORDER_INGEST'
                   ORDER BY r."startedAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let issues: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(i) FROM "StoreSyncIssue" i
                   WHERE i.tenant_id=$1::uuid AND i."storeId"=$2
                     AND i.status='OPEN' AND i.code IN
                     ('ORDER_INGEST_FAILED','ORDER_RECONCILE_FAILED',
                      'ORDER_RECONCILE_AT_LIMIT','WEBHOOK_FAILURE_RATE_HIGH')
                   ORDER BY i."lastSeenAt" DESC LIMIT 10"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let last_failure: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(f) FROM "StoreWebhookFailure" f
                   WHERE f.tenant_id=$1::uuid AND f."storeId"=$2
                     AND f.status='OPEN'
                   ORDER BY f."lastSeenAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((store, counts, last_delivery, last_run, issues, last_failure))
        })
    })
    .await?;
    let (store, c, last_delivery, last_run, issues, last_failure) = out;
    let (created, updated, skipped, failed) = (c.2, c.3, c.4, c.5);
    let total = created + updated + skipped + failed;
    let threshold = std::env::var("STORE_WEBHOOK_FAILURE_RATE_ALERT_THRESHOLD")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| *v > 0.0 && *v <= 1.0)
        .unwrap_or(0.1);
    let min_volume = std::env::var("STORE_WEBHOOK_FAILURE_RATE_MIN_VOLUME")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| *v > 0.0)
        .map(|v| v.floor() as i64)
        .unwrap_or(10);
    let failure_rate = if total >= min_volume && total > 0 {
        Some(failed as f64 / total as f64)
    } else {
        None
    };
    let triggered = failure_rate.is_some_and(|r| r >= threshold);
    if triggered {
        // evaluateAndAlert: upsert ONE issue row, never fail read.
        let rate = failure_rate.unwrap_or(0.0);
        let message = format!(
            "Webhook ingest failure rate {:.1}% over the last hour ({} failed of {} orders, threshold {:.0}%). Check the Sync Center issues for this store.",
            rate * 100.0,
            failed,
            total,
            threshold * 100.0
        );
        let sid2 = id.clone();
        let _ = with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"INSERT INTO "StoreSyncIssue" (tenant_id, id, "storeId",
                         code, "objectType", "objectKey", message, status,
                         occurrences, "firstSeenAt", "lastSeenAt")
                       VALUES ($1::uuid,$2,$3,'WEBHOOK_FAILURE_RATE_HIGH',
                         'ORDER',$4,$5,'OPEN',1,now(),now())
                       ON CONFLICT (tenant_id, "storeId", code, "objectKey")
                       DO UPDATE SET occurrences="StoreSyncIssue".occurrences+1,
                         message=EXCLUDED.message, "lastSeenAt"=now(),
                         status=CASE WHEN "StoreSyncIssue".status='RESOLVED'
                           THEN 'OPEN' ELSE "StoreSyncIssue".status END"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&sid2)
                .bind(format!("store:{sid2}:webhook:failure-rate"))
                .bind(&message)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await;
    }
    let last_delivery = last_delivery.map(|r| repo::sanitize(r.0));
    let last_seen = last_delivery
        .as_ref()
        .and_then(|d| d.get("firstSeenAt").cloned())
        .unwrap_or(Value::Null);
    let recent_delivery = c.1 > 0;
    let (hook_status, hook_detail) = if c.7 > 0 || c.6 > 0 {
        (
            "attention",
            if c.6 > 0 {
                "Open webhook intake failures exist for this store — deliveries are being rejected before ingest. See the failure list."
            } else {
                "An open webhook/ingest issue exists for this store — see issues."
            },
        )
    } else if recent_delivery {
        (
            "active",
            "A verified webhook delivery arrived in the last 24h.",
        )
    } else {
        (
            "unknown",
            "No verified delivery in the last 24h and no open issue — the store may be quiet, or no webhook may be registered (live hook status arrives with the webhook-health scheduler).",
        )
    };
    let last_failure = last_failure.map(|r| repo::sanitize(r.0));
    Ok(Json(json!({
        "storeId": id,
        "storeName": store.get("name"),
        "kind": store.get("kind"),
        "status": store.get("status"),
        "healthState": store.get("healthState").cloned().unwrap_or_else(|| json!("DISCONNECTED")),
        "lastHealthCheckAt": store.get("lastHealthCheckAt").cloned().unwrap_or(Value::Null),
        "deliveries": {"lastHour": c.0, "last24h": c.1,
            "lastSeenAt": last_seen,
            "lastTopic": last_delivery.as_ref().and_then(|d| d.get("topic").cloned()).unwrap_or(Value::Null)},
        "ingest": {"lastHour": {"total": total, "created": created,
                "updated": updated, "skipped": skipped, "failed": failed,
                "failureRate": failure_rate},
            "lastRun": last_run.map(|r| {
                let r = repo::sanitize(r.0);
                json!({"id": r.get("id"), "status": r.get("status"),
                    "startedAt": r.get("startedAt"),
                    "finishedAt": r.get("finishedAt").cloned().unwrap_or(Value::Null),
                    "failedCount": r.get("failedCount").cloned().unwrap_or_else(|| json!(0))})
            })},
        "issues": {"openCount": c.7,
            "recent": issues.into_iter().map(|r| {
                let r = repo::sanitize(r.0);
                json!({"code": r.get("code"), "message": r.get("message"),
                    "occurrences": r.get("occurrences"),
                    "lastSeenAt": r.get("lastSeenAt")})
            }).collect::<Vec<_>>()},
        "intakeFailures": {"openLast24h": c.6,
            "lastSeenAt": last_failure.as_ref().and_then(|f| f.get("lastSeenAt").cloned()).unwrap_or(Value::Null),
            "lastReason": last_failure.as_ref().and_then(|f| f.get("reason").cloned()).unwrap_or(Value::Null)},
        "hooks": {"status": hook_status, "detail": hook_detail},
        "alert": {"triggered": triggered, "threshold": threshold,
            "minVolume": min_volume},
    })))
}
