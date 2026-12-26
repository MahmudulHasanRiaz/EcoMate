//! Provider legs (wave 14+19a): geo/balance/track/cancel/booking/bulk via
//! ecomate-integrations ProviderHttp. Credentials: column > legacy
//! JSON (Node getCreds); encrypted blob only via cipher seam.
//! Provider None = honest 501. Secrets never logged/returned.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_integrations::outbound::provider::{Credentials, ProviderError};
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{CourierState, ro, rw, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;

fn perr(e: ProviderError) -> ApiError {
    ApiError::bad(e.0)
}
pub(super) fn need_provider(
    s: &CourierState,
) -> Result<Arc<ecomate_integrations::outbound::provider::ProviderHttp>, ApiError> {
    s.provider
        .clone()
        .ok_or_else(|| ApiError::not_implemented("courier provider client not wired"))
}

/// Load enabled credentials for one courier (Node getCreds message).
pub(super) async fn creds(
    s: &CourierState,
    t: uuid::Uuid,
    courier: &str,
) -> Result<Credentials, ApiError> {
    let c2 = courier.to_string();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(c) FROM "CourierCredentials" c
                   WHERE c.tenant_id=$1::uuid AND c.courier=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&c2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?;
    let row = row.filter(|r| r.get("enabled").and_then(Value::as_bool) == Some(true));
    let Some(row) = row else {
        return Err(ApiError::bad(format!(
            "{courier} is not configured or disabled"
        )));
    };
    let legacy = row.get("credentials").cloned().unwrap_or_else(|| json!({}));
    let mut fields = HashMap::new();
    for f in repo::SECRET_FIELDS
        .iter()
        .chain(["mode", "clientContext", "pickupStoreId", "pickup_store_id"].iter())
    {
        let col = row.get(f).and_then(Value::as_str).unwrap_or("");
        let leg = legacy.get(f).and_then(Value::as_str).unwrap_or("");
        let v = if col.is_empty() { leg } else { col };
        if !v.is_empty() {
            fields.insert(f.to_string(), v.to_string());
        }
    }
    // Encrypted blob wins only through cipher seam.
    if let Some(blob) = row
        .get("credentialsEnc")
        .and_then(Value::as_str)
        .filter(|b| !b.is_empty())
    {
        let cipher = s
            .cipher
            .as_ref()
            .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
        let plain = cipher
            .decrypt(blob)
            .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
        if let Some(obj) = plain.as_object() {
            for (k, v) in obj {
                if let Some(v) = v.as_str() {
                    fields.insert(k.clone(), v.to_string());
                }
            }
        }
    }
    let mode = fields
        .get("mode")
        .cloned()
        .unwrap_or_else(|| "production".into());
    Ok(Credentials { fields, mode })
}

type Ctx = Option<Extension<TenantContext>>;

/// GET cities — pathao first else carrybee; none = Node empty shape.
pub async fn cities(State(s): State<CourierState>, ctx: Ctx) -> HandlerResult {
    geo(&s, &ctx, None).await
}
/// GET zones?cityId=
pub async fn zones(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let city = q.get("cityId").cloned().unwrap_or_default();
    geo(&s, &ctx, Some(city)).await
}
async fn geo(s: &CourierState, ctx: &Ctx, city: Option<String>) -> HandlerResult {
    let t = tenant(ctx)?;
    let kind = if city.is_some() { "zones" } else { "cities" };
    // Configured-but-failing must not masquerade as "not configured"
    // (empty list, no retry) nor 400 the create-order form: try the
    // next courier, and if every configured courier fails answer
    // 503 with a human message so the client retries/backoffs.
    // Only "no courier enabled at all" is the 200 empty envelope.
    let mut configured = false;
    let mut last_err: Option<String> = None;
    for courier in ["pathao", "carrybee"] {
        let c = match creds(s, t, courier).await {
            Ok(c) => c,
            // creds() 400 = not configured/disabled: try next.
            Err(e) if e.0.status == 400 => continue,
            // DB/cipher failure: courier may be configured but
            // unreadable — count it, try next, surface 503 below.
            Err(e) => {
                configured = true;
                last_err = Some(e.0.message.as_str().unwrap_or_default().to_string());
                continue;
            }
        };
        configured = true;
        let p = match need_provider(s) {
            Ok(p) => p,
            Err(e) => {
                last_err = Some(e.0.message.as_str().unwrap_or_default().to_string());
                continue;
            }
        };
        match p.geo(courier, &c, city.as_deref()).await {
            Ok(v) => return Ok(Json(v)),
            Err(e) => last_err = Some(e.0),
        }
    }
    if configured {
        tracing::warn!(kind, error = ?last_err, "courier geo lookup failed for all configured couriers");
        return Err(ApiError(ecomate_core::error::HttpError::new(
            503,
            format!(
                "Courier {kind} are temporarily unavailable. Please try again in a moment."
            ),
        )));
    }
    Ok(Json(
        json!({kind: [], "courierConfigured": false, "source": null}),
    ))
}

/// GET steadfast/balance
pub async fn steadfast_balance(State(s): State<CourierState>, ctx: Ctx) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_balance(&c)
            .await
            .map_err(perr)?,
    ))
}
/// GET redx/parcel/{id} + redx/track/{id}
pub async fn redx_parcel(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    redx_read(&s, &ctx, &id, false).await
}
/// GET redx/track/{id}
pub async fn redx_track(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    redx_read(&s, &ctx, &id, true).await
}
async fn redx_read(s: &CourierState, ctx: &Ctx, id: &str, track: bool) -> HandlerResult {
    let t = tenant(ctx)?;
    let c = creds(s, t, "redx").await?;
    Ok(Json(
        need_provider(s)?
            .redx_parcel(&c, id, track)
            .await
            .map_err(perr)?,
    ))
}
/// GET redx/charge
pub async fn redx_charge(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    // Node validates before credential load.
    ecomate_integrations::outbound::provider::redx_charge_query(&q).map_err(perr)?;
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "redx").await?;
    Ok(Json(
        need_provider(&s)?.redx_charge(&c, &q).await.map_err(perr)?,
    ))
}
/// PATCH redx/cancel/{id}
pub async fn redx_cancel(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let reason = body
        .as_ref()
        .and_then(|Json(v)| v.get("reason").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "redx").await?;
    Ok(Json(
        need_provider(&s)?
            .redx_cancel(&c, &id, &reason)
            .await
            .map_err(perr)?,
    ))
}
/// GET carrybee/details/{id}
pub async fn carrybee_details(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "carrybee").await?;
    Ok(Json(
        need_provider(&s)?
            .carrybee_details(&c, &id)
            .await
            .map_err(perr)?,
    ))
}
/// POST carrybee/cancel/{id}
pub async fn carrybee_cancel(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let reason = body
        .as_ref()
        .and_then(|Json(v)| {
            v.get("reason")
                .or_else(|| v.get("cancellation_reason"))
                .and_then(Value::as_str)
        })
        .unwrap_or("")
        .to_string();
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "carrybee").await?;
    Ok(Json(
        need_provider(&s)?
            .carrybee_cancel(&c, &id, &reason)
            .await
            .map_err(perr)?,
    ))
}
/// Push one courier cancel (Node DispatchCancelService
/// callCourierCancel): carrybee/redx/pathao via provider client.
/// Caller wraps failure as 503 (nothing written yet).
pub(crate) async fn cancel_dispatch(
    s: &CourierState,
    t: uuid::Uuid,
    courier: &str,
    reference: &str,
    reason: &str,
) -> Result<Value, ApiError> {
    let p = need_provider(s)?;
    let c = creds(s, t, courier).await?;
    match courier {
        "carrybee" => p.carrybee_cancel(&c, reference, reason).await,
        "redx" => p.redx_cancel(&c, reference, reason).await,
        "pathao" => p.pathao_cancel(&c, reference).await,
        other => {
            return Err(ApiError::bad(format!(
                "{other} bookings cannot be cancelled from here"
            )));
        }
    }
    .map_err(perr)
}

/// GET pathao/info/{id}
pub async fn pathao_info(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "pathao").await?;
    Ok(Json(
        need_provider(&s)?
            .pathao_info(&c, &id)
            .await
            .map_err(perr)?,
    ))
}

/// Load orders enriched for booking (items+product name/weight,
/// payments) in request order; missing ids dropped (Node findMany).
async fn load_orders(
    s: &CourierState,
    t: uuid::Uuid,
    ids: &[String],
) -> Result<Vec<Value>, ApiError> {
    let ids = ids.to_vec();
    let ids_q = ids.clone();
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT to_jsonb(o) || jsonb_build_object(
                     'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'manualName', oi."manualName", 'quantity', oi.quantity,
                        'price', oi.price::text,
                        'product', CASE WHEN pr.id IS NULL THEN NULL ELSE
                          jsonb_build_object('name', pr.name,
                            'weightGram', pr."weightGram") END)
                        ORDER BY oi."createdAt")
                       FROM "OrderItem" oi
                       LEFT JOIN "Product" pr
                         ON pr.tenant_id=$1::uuid AND pr.id=oi."productId"
                       WHERE oi.tenant_id=$1::uuid AND oi."orderId"=o.id),
                       '[]'::jsonb),
                     'payments', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'status', pay.status::text, 'amount', pay.amount::text))
                       FROM "Payment" pay
                       WHERE pay.tenant_id=$1::uuid AND pay."orderId"=o.id),
                       '[]'::jsonb))
                   FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o.id::text = ANY($2::text[])
                     AND o."trashedAt" IS NULL"#,
            )
            .bind(t)
            .bind(&ids_q)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    let mut ordered = Vec::new();
    for id in ids {
        if let Some(o) = rows
            .iter()
            .find(|o| o.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            ordered.push(o.clone());
        }
    }
    Ok(ordered)
}

/// Best-effort booking persistence (Node: DB failure after a real
/// booking logs, never un-books). Order stamp + Dispatch row +
/// dispatch log; column shapes verify at golden.
async fn persist_booking(
    s: &CourierState,
    t: uuid::Uuid,
    courier: &str,
    order: &Value,
    booked: &Value,
) {
    let order_id = order
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let Ok(order_uuid) = order_id.parse::<uuid::Uuid>() else {
        return;
    };
    let consignment = booked
        .get("consignmentId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tracking = booked
        .get("trackingCode")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tracking_url = booked
        .get("trackingUrl")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let amount = ecomate_integrations::outbound::courier_booking::collectable(order);
    let courier = courier.to_string();
    let result = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "Order" SET "courierService"=$3,
                     "courierConsignmentId"=COALESCE(NULLIF($4,''),"courierConsignmentId"),
                     "courierTrackingCode"=COALESCE(NULLIF($5,''),"courierTrackingCode")
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(order_uuid)
            .bind(&courier)
            .bind(&consignment)
            .bind(&tracking)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"INSERT INTO "Dispatch" (id, tenant_id, "orderId", courier,
                     "consignmentId", "trackingCode", "trackingUrl", status,
                     "courierAmount", "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,NULLIF($4,''),
                     NULLIF($5,''),NULLIF($6,''),'DISPATCHED',$7::numeric,now(),now())"#,
            )
            .bind(t)
            .bind(order_uuid)
            .bind(&courier)
            .bind(&consignment)
            .bind(&tracking)
            .bind(&tracking_url)
            .bind(amount.to_string())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    if let Err(e) = result {
        tracing::error!(error = ?e.0, "booking persisted failed after provider success");
    }
}

fn booking_err_value(
    id: &str,
    e: &ecomate_integrations::outbound::courier_booking::BookingError,
) -> Value {
    let mut out = json!({"id": id, "ok": false, "message": e.message,
        "courier": e.courier, "status": e.status});
    if let Some(errors) = &e.errors {
        out["errors"] = errors.clone();
    }
    out
}

/// POST dispatch/{courier} — Node dispatch(): already-dispatched +
/// pending-payment gates per order, then provider booking. Result
/// array Node-shaped. Account/set resolution = credential row
/// (channel assignment gap named in coverage doc).
pub async fn dispatch_book(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(courier): Path<String>,
    Json(dto): Json<super::dto::DispatchDto>,
) -> HandlerResult {
    super::handlers::assert_courier(&courier)?;
    let ids = dto.order_ids.clone().unwrap_or_default();
    if ids.is_empty() {
        return Err(ApiError::bad("orderIds is required"));
    }
    let p = need_provider(&s)?;
    let t = tenant(&ctx)?;
    let orders = load_orders(&s, t, &ids).await?;
    // Already-dispatched set (any Dispatch row for courier+order).
    let order_ids: Vec<String> = orders
        .iter()
        .filter_map(|o| o.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let courier2 = courier.clone();
    let dispatched: Vec<String> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String,)> = sqlx::query_as(
                r#"SELECT DISTINCT "orderId"::text FROM "Dispatch"
                   WHERE tenant_id=$1::uuid AND courier=$2
                     AND "orderId"::text = ANY($3::text[])"#,
            )
            .bind(t)
            .bind(&courier2)
            .bind(&order_ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    let c = creds(&s, t, &courier).await?;
    let mut results = Vec::new();
    for order in &orders {
        let id = order.get("id").and_then(Value::as_str).unwrap_or_default();
        if dispatched.iter().any(|d| d == id) {
            results.push(json!({"id": id, "ok": false, "message": "Already dispatched"}));
            continue;
        }
        let pending = order
            .get("payments")
            .and_then(Value::as_array)
            .is_some_and(|ps| {
                ps.iter()
                    .any(|p| p.get("status").and_then(Value::as_str) == Some("PENDING"))
            });
        if pending {
            results.push(json!({"id": id, "ok": false,
                "message": "Cannot dispatch: order has payment(s) awaiting verification — verify or reject them first"}));
            continue;
        }
        match p.book(&courier, &c, order).await {
            Ok(booked) => {
                persist_booking(&s, t, &courier, order, &booked).await;
                let mut out = json!({"id": id, "ok": true});
                if let (Some(o), Some(b)) = (out.as_object_mut(), booked.as_object()) {
                    for (k, v) in b {
                        o.insert(k.clone(), v.clone());
                    }
                }
                results.push(out);
            }
            Err(e) => results.push(booking_err_value(id, &e)),
        }
    }
    Ok(Json(Value::Array(results)))
}

/// POST steadfast/bulk {orderIds} → Node {success, failed}.
pub async fn steadfast_bulk(
    State(s): State<CourierState>,
    ctx: Ctx,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let ids = order_ids(&body);
    let p = need_provider(&s)?;
    let t = tenant(&ctx)?;
    let orders = load_orders(&s, t, &ids).await?;
    let c = creds(&s, t, "steadfast").await?;
    let out = p
        .steadfast_bulk(&c, &orders)
        .await
        .map_err(|e| ApiError::bad(e.message))?;
    if let Some(success) = out.get("success").and_then(Value::as_array) {
        for entry in success {
            let invoice = entry
                .get("orderId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if let Some(order) = orders
                .iter()
                .find(|o| o.get("displayId").and_then(Value::as_str) == Some(invoice))
            {
                persist_booking(&s, t, "steadfast", order, entry).await;
            }
        }
    }
    Ok(Json(out))
}

/// POST pathao/bulk {orderIds} → Node accepted/async shape.
pub async fn pathao_bulk(
    State(s): State<CourierState>,
    ctx: Ctx,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let ids = order_ids(&body);
    let p = need_provider(&s)?;
    let t = tenant(&ctx)?;
    let orders = load_orders(&s, t, &ids).await?;
    let c = creds(&s, t, "pathao").await?;
    let out = p
        .pathao_bulk(&c, &orders)
        .await
        .map_err(|e| ApiError::bad(e.message))?;
    // Accepted rows: stamp courierService only (consignment lands via
    // webhook; Dispatch accepted-row persistence gap named).
    for order in &orders {
        persist_booking(&s, t, "pathao", order, &json!({})).await;
    }
    Ok(Json(out))
}

fn order_ids(body: &Option<Json<Value>>) -> Vec<String> {
    body.as_ref()
        .and_then(|Json(v)| v.get("orderIds").and_then(Value::as_array).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect()
}
fn page_all(q: &HashMap<String, String>) -> (Option<i64>, Option<bool>) {
    (
        q.get("page").and_then(|v| v.parse().ok()),
        if q.get("all").map(String::as_str) == Some("false") {
            Some(false)
        } else {
            None
        },
    )
}

/// GET steadfast/payments?page=&all=
pub async fn steadfast_payments(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    let (page, all) = page_all(&q);
    Ok(Json(
        need_provider(&s)?
            .steadfast_payments(&c, page, all)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/payment/{id}
pub async fn steadfast_payment(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_payment(&c, &id)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/police-stations
pub async fn steadfast_police_stations(State(s): State<CourierState>, ctx: Ctx) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_police_stations(&c)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/returns?page=&all=
pub async fn steadfast_returns(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    let (page, all) = page_all(&q);
    Ok(Json(
        need_provider(&s)?
            .steadfast_returns(&c, page, all)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/return/{id}
pub async fn steadfast_return(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_return(&c, &id)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// POST steadfast/return {consignment_id|invoice|tracking_code,reason}
pub async fn steadfast_create_return(
    State(s): State<CourierState>,
    ctx: Ctx,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    Ok(Json(
        need_provider(&s)?
            .steadfast_create_return(&c, &body)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
