//! Wave 23 store webhook intake (Node store-webhook.service):
//! verify HMAC over RAW body -> dedupe deliveryKey claim -> topic
//! routing -> enqueue -> ack. Generic 401 on unknown/disconnected/
//! native/bad-signature/stale (no oracle); missing delivery id =
//! 400 + anomaly row; failures recorded sanitized (never raw body,
//! never secret). Tenant: Node resolves via platform binding;
//! host TenantContext used, absence = generic 401 (named gap).
//! Order/product/bridge-extension ingest legs enqueue through the
//! job seam — seam absent = conditional 501 BEFORE delivery claim
//! so the provider retry is not deduped away.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use ecomate_db::with_tenant;
use ecomate_domain::stores::order_sync_skip_reason;
use ecomate_integrations::webhook::{Provider, StoreHeaders, WebhookError, verify_store_delivery};
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, ro, rw, tenant};
use super::handlers_bridge::now_ms;
use super::handlers_ops::{Ctx, begin_run, finish_run, job_seam};
use super::repo;

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}
fn unauthorized() -> ApiError {
    ApiError::unauthorized("Unauthorized")
}
fn is_order_topic(topic: &str) -> bool {
    let t = topic.trim().to_lowercase();
    t == "orders" || t.starts_with("orders/") || t.starts_with("order.")
}
fn is_product_topic(topic: &str) -> bool {
    matches!(
        topic.trim().to_lowercase().as_str(),
        "products/update" | "product.updated"
    )
}

/// Sanitized failure payload (Node sanitizeFailurePayload shape:
/// externalOrderId/status/total/currency/itemCount only — no PII,
/// no secrets). Money total kept as exact JSON value, never float-
/// recomputed.
fn sanitize_payload(payload: &Value) -> Value {
    let external_id = payload
        .get("id")
        .and_then(|v| match v {
            Value::Number(n) => Some(n.to_string()),
            Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
            _ => None,
        })
        .or_else(|| {
            payload
                .get("externalOrderId")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let mut out = serde_json::Map::new();
    if let Some(id) = external_id.filter(|v| v != "unknown") {
        out.insert("externalOrderId".into(), json!(id));
    }
    if let Some(status) = payload.get("status").and_then(Value::as_str) {
        out.insert("status".into(), json!(status));
    }
    if let Some(total) = payload.get("total") {
        out.insert("total".into(), total.clone());
    }
    if let Some(currency) = payload.get("currency").and_then(Value::as_str) {
        out.insert("currency".into(), json!(currency));
    }
    let item_count = payload
        .get("line_items")
        .or_else(|| payload.get("lineItems"))
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);
    out.insert("itemCount".into(), json!(item_count));
    Value::Object(out)
}

/// Best-effort StoreWebhookFailure record (compact-state upsert);
/// never changes the intake response.
async fn record_failure(
    s: &StoresState,
    t: Uuid,
    store_id: Option<&str>,
    delivery_key: Option<&str>,
    topic: Option<&str>,
    reason: &str,
    payload: Option<Value>,
) {
    let vals: Vec<Option<String>> = [
        store_id.map(str::to_string),
        delivery_key.map(str::to_string),
        topic.map(str::to_string),
        Some(reason.to_string()),
    ]
    .into();
    let _ = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "StoreWebhookFailure" (tenant_id, id,
                     "storeId", "deliveryKey", topic, reason, status,
                     payload, occurrences, "firstSeenAt", "lastSeenAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,'OPEN',$7,1,now(),now())
                   ON CONFLICT (tenant_id, "storeId", reason, "deliveryKey")
                   DO UPDATE SET occurrences="StoreWebhookFailure".occurrences+1,
                     "lastSeenAt"=now(), topic=EXCLUDED.topic"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&vals[0])
            .bind(&vals[1])
            .bind(&vals[2])
            .bind(&vals[3])
            .bind(&payload)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
}

struct Intake {
    provider: Provider,
    kind: &'static str,
    sig_header: &'static str,
    delivery_header: &'static str,
    topic_header: &'static str,
    ts_headers: &'static [&'static str],
}

async fn intake(
    s: StoresState,
    ctx: Ctx,
    store_key: String,
    headers: HeaderMap,
    raw: Bytes,
    cfg: Intake,
) -> HandlerResult {
    // J-07 Woo-header gate: scanner noise quiet-acks before DB work.
    if cfg.kind == "WOOCOMMERCE"
        && [
            "x-wc-webhook-topic",
            "x-wc-webhook-event",
            "x-wc-webhook-source",
        ]
        .iter()
        .all(|h| header(&headers, h).is_none())
    {
        return Ok(Json(json!({"received": true, "duplicate": false})));
    }
    let t = tenant(&ctx).map_err(|_| unauthorized())?;
    let topic_claimed = header(&headers, cfg.topic_header).map(str::to_string);
    let key = store_key.clone();
    let store = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value, Option<String>)> = sqlx::query_as(
                r#"SELECT row_to_json(s), c."credentialsEnc"
                   FROM "Store" s
                   LEFT JOIN LATERAL (SELECT "credentialsEnc"
                     FROM "StoreCredential" WHERE tenant_id=$1::uuid
                       AND "storeId"=s.id ORDER BY "createdAt" DESC
                     LIMIT 1) c ON true
                   WHERE s.tenant_id=$1::uuid AND s.id::text=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| unauthorized())?;
            Ok::<_, ApiError>(row.map(|(j, blob)| (repo::sanitize(j), blob)))
        })
    })
    .await?;
    let Some((store, blob)) = store.filter(|(st, _)| {
        st.get("kind").and_then(Value::as_str) != Some("NATIVE")
            && st.get("status").and_then(Value::as_str) != Some("DISCONNECTED")
    }) else {
        record_failure(
            &s,
            t,
            None,
            None,
            topic_claimed.as_deref(),
            "UNKNOWN_STORE",
            Some(
                json!({"storeKey": format!("{}…", &store_key.chars().take(8).collect::<String>())}),
            ),
        )
        .await;
        return Err(unauthorized());
    };
    let store_id = store
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&store_key)
        .to_string();
    let secrets = blob
        .filter(|b| !b.is_empty())
        .and_then(|b| s.cipher.as_ref().and_then(|c| c.decrypt(&b).ok()))
        .unwrap_or_else(|| json!({}));
    let secret = secrets
        .get("webhookSecret")
        .or_else(|| {
            if cfg.kind == "SHOPIFY" {
                secrets.get("clientSecret")
            } else {
                None
            }
        })
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let ts = cfg.ts_headers.iter().find_map(|h| header(&headers, h));
    let store_headers = StoreHeaders {
        signature: header(&headers, cfg.sig_header),
        delivery_id: header(&headers, cfg.delivery_header),
        topic: topic_claimed.as_deref(),
        timestamp: ts,
    };
    let delivery = match verify_store_delivery(
        cfg.provider,
        &store_id,
        &store_headers,
        &raw,
        &secret,
        now_ms(),
    ) {
        Ok(d) => d,
        Err(WebhookError::MissingDeliveryId) => {
            record_failure(
                &s,
                t,
                Some(&store_id),
                None,
                topic_claimed.as_deref(),
                "MISSING_DELIVERY_ID",
                None,
            )
            .await;
            return Err(ApiError::bad("Missing delivery id"));
        }
        Err(WebhookError::MissingSecret) => {
            record_failure(
                &s,
                t,
                Some(&store_id),
                None,
                topic_claimed.as_deref(),
                "NO_SECRET",
                None,
            )
            .await;
            return Err(unauthorized());
        }
        Err(_) => {
            record_failure(
                &s,
                t,
                Some(&store_id),
                None,
                topic_claimed.as_deref(),
                "SIGNATURE_MISMATCH",
                None,
            )
            .await;
            return Err(unauthorized());
        }
    };
    let topic = delivery.topic.clone();
    let payload: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    let order_topic = is_order_topic(&topic);
    let product_topic = is_product_topic(&topic);
    let bridge_topic = cfg.kind == "CUSTOM"
        && matches!(
            topic.trim().to_lowercase().as_str(),
            "checkout.lead" | "review.created"
        );
    // Ingest legs need the job seam; check BEFORE claiming the
    // delivery so a provider retry after wiring is not deduped.
    let seam = if order_topic || product_topic || bridge_topic {
        Some(job_seam(&s)?)
    } else {
        None
    };
    // Atomic dedupe claim: deliveryKey unique is the claim.
    let (sid, dkey, topic2) = (
        store_id.clone(),
        delivery.delivery_key.clone(),
        topic.clone(),
    );
    let inserted = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"INSERT INTO "StoreWebhookDelivery" (tenant_id, id,
                     "storeId", "deliveryKey", topic, "duplicateCount",
                     "firstSeenAt", "lastSeenAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,0,now(),now())
                   ON CONFLICT ("deliveryKey") DO UPDATE SET
                     "duplicateCount"="StoreWebhookDelivery"."duplicateCount"+1,
                     "lastSeenAt"=now()
                   RETURNING (xmax = 0) AS inserted"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&sid)
            .bind(&dkey)
            .bind(if topic2.is_empty() {
                None
            } else {
                Some(topic2.as_str())
            })
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            use sqlx::Row as _;
            Ok::<_, ApiError>(r.try_get::<bool, _>("inserted").unwrap_or(true))
        })
    })
    .await?;
    if !inserted {
        return Ok(Json(json!({"received": true, "duplicate": true})));
    }
    if bridge_topic {
        // Claimed + audited; checkout-lead/review ingest has no seam
        // in StoresState — conditional leg named, ack like Node's
        // malformed-optional-payload path would be a fake, so 501.
        return Err(ApiError::not_implemented(
            "bridge checkout-lead/review ingest seam not wired",
        ));
    }
    if product_topic {
        let Some(seam) = seam else {
            return Err(ApiError::not_implemented(
                "store sync job enqueue seam not wired",
            ));
        };
        let remote_id = payload
            .get("id")
            .and_then(|v| match v {
                Value::Number(n) => Some(n.to_string()),
                Value::String(x) => Some(x.clone()),
                _ => None,
            })
            .unwrap_or_default();
        let job_id = format!("webhook-product:{}", delivery.delivery_key);
        if seam
            .enqueue_job(
                t,
                "store-product-sync",
                "webhook-product",
                json!({"storeId": store_id, "remoteId": remote_id,
                       "deliveryKey": delivery.delivery_key, "topic": topic}),
                &job_id,
            )
            .await
            .is_err()
        {
            record_failure(
                &s,
                t,
                Some(&store_id),
                Some(&delivery.delivery_key),
                Some(&topic),
                "ENQUEUE_FAILED",
                Some(sanitize_payload(&payload)),
            )
            .await;
            return Err(ApiError::unavailable(
                "Webhook ingest temporarily unavailable",
            ));
        }
        return Ok(Json(json!({"received": true, "duplicate": false})));
    }
    if !order_topic {
        return Ok(Json(json!({"received": true, "duplicate": false})));
    }
    // Store auto-sync/scope gate: ack without ingest, visible skip.
    let auto_sync = store.get("autoSyncEnabled").and_then(Value::as_bool);
    if let Some(reason) = order_sync_skip_reason(Some((auto_sync, store.get("settings")))) {
        record_failure(
            &s,
            t,
            Some(&store_id),
            Some(&delivery.delivery_key),
            Some(&topic),
            "SKIPPED",
            Some(sanitize_payload(&payload)),
        )
        .await;
        return Ok(Json(json!({"received": true, "duplicate": false,
            "skipped": true, "skipReason": format!("{reason:?}")})));
    }
    let Some(seam) = seam else {
        return Err(ApiError::not_implemented(
            "store sync job enqueue seam not wired",
        ));
    };
    let run_id = begin_run(&s, t, "ORDER_INGEST", "WEBHOOK", Some(&store_id)).await?;
    let job_id = format!("webhook:{}", delivery.delivery_key);
    let slug = match cfg.kind {
        "WOOCOMMERCE" => "woocommerce",
        "SHOPIFY" => "shopify",
        _ => "custom",
    };
    if seam
        .enqueue_job(
            t,
            "store-order-ingest",
            "webhook-order",
            json!({"runId": run_id, "storeId": store_id,
                   "rawOrder": payload, "deliveryKey": delivery.delivery_key,
                   "topic": topic, "provider": slug}),
            &job_id,
        )
        .await
        .is_err()
    {
        record_failure(
            &s,
            t,
            Some(&store_id),
            Some(&delivery.delivery_key),
            Some(&topic),
            "ENQUEUE_FAILED",
            Some(sanitize_payload(&payload)),
        )
        .await;
        finish_run(&s, t, &run_id, true).await;
        return Err(ApiError::unavailable(
            "Webhook ingest temporarily unavailable",
        ));
    }
    Ok(Json(json!({"received": true, "duplicate": false})))
}

/// POST /api/webhooks/stores/woocommerce/{storeKey}
pub(crate) async fn woo(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(store_key): Path<String>,
    headers: HeaderMap,
    raw: Bytes,
) -> HandlerResult {
    intake(
        s,
        ctx,
        store_key,
        headers,
        raw,
        Intake {
            provider: Provider::WooCommerce,
            kind: "WOOCOMMERCE",
            sig_header: "x-wc-webhook-signature",
            delivery_header: "x-wc-webhook-delivery-id",
            topic_header: "x-wc-webhook-topic",
            ts_headers: &["x-wc-webhook-timestamp", "x-ecomate-timestamp"],
        },
    )
    .await
}
/// POST /api/webhooks/stores/shopify/{storeKey}
pub(crate) async fn shopify(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(store_key): Path<String>,
    headers: HeaderMap,
    raw: Bytes,
) -> HandlerResult {
    intake(
        s,
        ctx,
        store_key,
        headers,
        raw,
        Intake {
            provider: Provider::Shopify,
            kind: "SHOPIFY",
            sig_header: "x-shopify-hmac-sha256",
            delivery_header: "x-shopify-webhook-id",
            topic_header: "x-shopify-topic",
            ts_headers: &["x-shopify-timestamp", "x-ecomate-timestamp"],
        },
    )
    .await
}
/// POST /api/webhooks/stores/custom/{storeKey}
pub(crate) async fn custom(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(store_key): Path<String>,
    headers: HeaderMap,
    raw: Bytes,
) -> HandlerResult {
    intake(
        s,
        ctx,
        store_key,
        headers,
        raw,
        Intake {
            provider: Provider::CustomBridge,
            kind: "CUSTOM",
            sig_header: "x-ecomate-signature",
            delivery_header: "x-ecomate-delivery-id",
            topic_header: "x-ecomate-topic",
            ts_headers: &["x-ecomate-timestamp"],
        },
    )
    .await
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn topic_routing_node_shapes() {
        assert!(is_order_topic("orders/create"));
        assert!(is_order_topic("order.created"));
        assert!(!is_order_topic("products/update"));
        assert!(is_product_topic("product.updated"));
        assert!(!is_product_topic("products/create"));
    }

    #[test]
    fn sanitize_payload_drops_pii_and_secrets() {
        let out = sanitize_payload(&json!({"id": 42, "status": "processing",
            "total": "1250.50", "currency": "BDT",
            "billing": {"phone": "01"}, "webhookSecret": "x",
            "line_items": [{}, {}]}));
        assert_eq!(out["externalOrderId"], "42");
        assert_eq!(out["total"], "1250.50");
        assert_eq!(out["itemCount"], 2);
        assert!(out.get("billing").is_none());
        assert!(out.get("webhookSecret").is_none());
    }
}
