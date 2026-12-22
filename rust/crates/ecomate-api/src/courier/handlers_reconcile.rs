//! POST steadfast/reconcile-return (Node reconcileSteadfastReturn):
//! status ONLY from GET /status_with_return_status_by_cid, dispatch
//! RETURN_PENDING/PARTIAL max (never RETURNED), Return stage only
//! (stock held until staff receive), COD never owed.

use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, State};
use ecomate_db::with_tenant;
use ecomate_domain::courier::map_steadfast_return_status;
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{CourierState, rw, tenant};
use super::handlers_provider::{creds, need_provider};
use super::handlers_webhook_advance::try_advance;
use super::handlers_webhook_repo as wr;
use super::handlers_webhook_returns::record_return_signal;
use super::handlers_webhook_timeline::{add_timeline, extra_map};
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

/// Node getSteadfastReturnStatus. Booking-set resolution is the
/// existing provider-leg gap (single credential row); named in
/// coverage doc. Error messages Node jsonFetch-exact (body slice
/// is the provider's, secret-free by construction of the call).
async fn return_status(
    s: &CourierState,
    t: uuid::Uuid,
    consignment_id: &str,
) -> Result<String, ApiError> {
    need_provider(s)?;
    let c = creds(s, t, "steadfast").await?;
    let (Some(api_key), Some(secret_key)) = (c.get("apiKey"), c.get("secretKey")) else {
        return Err(ApiError::bad("Steadfast API key/secret not configured"));
    };
    let base = ecomate_integrations::outbound::provider::base_url("steadfast", &c.mode);
    let url = format!(
        "{base}/status_with_return_status_by_cid/{}",
        ecomate_integrations::outbound::provider::urlenc(consignment_id)
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap_or_default();
    let res = client
        .get(url)
        .header("Api-Key", api_key)
        .header("Secret-Key", secret_key)
        .header("Content-Type", "application/json")
        .send()
        .await
        .map_err(|e| ApiError::bad(format!("courier API request failed: {}", e.without_url())))?;
    let status = res.status().as_u16();
    let raw = res.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        let body: String = if raw.is_empty() {
            "(empty response body)".into()
        } else {
            raw.chars().take(200).collect()
        };
        return Err(ApiError::bad(format!(
            "HTTP {status} from courier API: {body}"
        )));
    }
    let data: Value = serde_json::from_str(&raw).map_err(|_| {
        let body: String = raw.chars().take(200).collect();
        ApiError::bad(format!(
            "Courier API returned non-JSON (HTTP {status}): {body}"
        ))
    })?;
    let delivery = data
        .get("delivery_status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if delivery.is_empty() {
        return Err(ApiError::bad(
            "Steadfast return-status answer carried no delivery_status",
        ));
    }
    Ok(delivery)
}

/// POST /api/couriers/steadfast/reconcile-return {consignmentId}
pub async fn steadfast_reconcile_return(
    State(s): State<CourierState>,
    ctx: Ctx,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let consignment_id = body
        .as_ref()
        .and_then(|Json(v)| v.get("consignmentId"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if consignment_id.is_empty() {
        return Err(ApiError::bad("Missing consignment_id"));
    }
    let t = tenant(&ctx)?;
    let delivery_status = return_status(&s, t, &consignment_id).await?;
    let raw_status = delivery_status.to_lowercase();
    let Some(mapped) = map_steadfast_return_status(Some(&raw_status)) else {
        return Ok(Json(json!({
            "reconciled": false,
            "deliveryStatus": raw_status,
            "reason": "Not a return status — use the normal courier sync for this label",
        })));
    };
    let dispatch_status = mapped.dispatch_status.as_str();
    let advance = mapped.advance_order;
    let cid = consignment_id.clone();
    let raw = raw_status.clone();
    let result = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let order = wr::find_order(conn, t, "steadfast", &cid, None, false)
                .await?
                .ok_or_else(|| {
                    ApiError::not_found(format!(
                        "Order not found for consignment {cid}"
                    ))
                })?;
            wr::set_order_courier(conn, t, &order.id, &raw, "steadfast", None).await?;
            wr::fill_manual(conn, t, &order.id, "steadfast", &cid, None).await?;
            wr::upsert_dispatch(
                conn,
                t,
                Some(&order.id),
                "steadfast",
                &cid,
                dispatch_status,
                &json!({}),
                Some(&raw),
                None,
            )
            .await?;
            let is_received = raw.ends_with("_received");
            let is_partial = raw.starts_with("partial");
            if let Some(target) = advance {
                try_advance(conn, t, &order.id, target, false, "steadfast").await?;
            }
            // Return stage only; partial never auto-created (HELD).
            let linked = record_return_signal(
                conn,
                t,
                &order.id,
                "steadfast",
                &raw,
                if is_received { "DELIVERED" } else { "IN_PROGRESS" },
                if is_partial { "PARTIAL" } else { "FULL" },
                Some(&cid),
                None,
                None,
            )
            .await?;
            let (return_status, remarks) = match &linked {
                None => (
                    "HELD",
                    "Courier reports part of the parcel back — NO Return exists; HOLD + staff alert: staff creates the Return with the actual items (sheet Rule 27b); stock held, nothing restored yet"
                        .to_string(),
                ),
                Some(_) if !is_received => (
                    "IN_TRANSIT",
                    "Return in progress — stock held, nothing restored yet".to_string(),
                ),
                Some((return_id, display_id)) => (
                    "DELIVERED",
                    if is_partial {
                        format!(
                            "Parcel back with the merchant — partial return {} awaiting staff receive; stock held, nothing restored yet",
                            display_id.as_deref().unwrap_or(return_id)
                        )
                    } else {
                        "Parcel back with the merchant — awaiting staff receive; stock held, nothing restored yet"
                            .to_string()
                    },
                ),
            };
            add_timeline(
                conn,
                t,
                &order.id,
                "steadfast",
                dispatch_status,
                &extra_map(&[
                    ("return_type", Some(json!(raw))),
                    ("remarks", Some(json!(remarks))),
                ]),
            )
            .await?;
            Ok::<_, ApiError>(json!({
                "reconciled": true,
                "deliveryStatus": raw,
                "dispatchStatus": dispatch_status,
                "returnStatus": return_status,
                "stockReconciled": false,
                "codOwed": false,
            }))
        })
    })
    .await?;
    Ok(Json(result))
}
