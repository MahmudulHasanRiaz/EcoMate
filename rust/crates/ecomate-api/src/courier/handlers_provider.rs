//! Provider legs (wave 14): geo/balance/track/cancel/booking via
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
use super::handlers::{CourierState, ro, tenant};
use super::repo;
use crate::tenant_middleware::TenantContext;

fn perr(e: ProviderError) -> ApiError {
    ApiError::bad(e.0)
}
fn need_provider(
    s: &CourierState,
) -> Result<Arc<ecomate_integrations::outbound::provider::ProviderHttp>, ApiError> {
    s.provider
        .clone()
        .ok_or_else(|| ApiError::not_implemented("courier provider client not wired"))
}

/// Load enabled credentials for one courier (Node getCreds message).
async fn creds(s: &CourierState, t: uuid::Uuid, courier: &str) -> Result<Credentials, ApiError> {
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
        .chain(["mode", "clientContext"].iter())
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
    for courier in ["pathao", "carrybee"] {
        if let Ok(c) = creds(s, t, courier).await {
            let p = need_provider(s)?;
            return Ok(Json(
                p.geo(courier, &c, city.as_deref()).await.map_err(perr)?,
            ));
        }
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

/// Steadfast booking payload from order row (Node fields; sanitize
/// caps invoice/name/phone/address). Pure — golden-tested.
pub fn steadfast_payload(order: &Value) -> Value {
    let addr = order
        .get("shippingAddress")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let s = |v: Option<&Value>, cap: usize| -> String {
        v.and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .filter(|c| !"{};<$>".contains(*c))
            .take(cap)
            .collect()
    };
    let name = addr
        .get("name")
        .or_else(|| order.get("customerName"))
        .cloned()
        .unwrap_or(Value::Null);
    let phone = addr
        .get("phone")
        .or_else(|| order.get("customerPhone"))
        .cloned()
        .unwrap_or(Value::Null);
    let address = addr
        .get("address")
        .or_else(|| addr.get("fullAddress"))
        .cloned()
        .unwrap_or(json!("Dhaka"));
    json!({
        "invoice": s(order.get("displayId"), 100),
        "recipient_name": s(Some(&name), 100),
        "recipient_phone": s(Some(&phone), 40),
        "recipient_address": s(Some(&address), 490),
        "cod_amount": order.get("total").cloned().unwrap_or(json!(0)),
        "delivery_type": if addr.get("deliveryType").and_then(Value::as_str) == Some("hub") { 1 } else { 0 },
    })
}

/// POST dispatch/{courier} booking leg: steadfast real; other
/// couriers honest 501 (payload builders not yet ported).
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
    if courier != "steadfast" {
        return Err(ApiError::not_implemented(
            "courier booking payload leg not yet ported for this courier",
        ));
    }
    let p = need_provider(&s)?;
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    let mut results = Vec::new();
    for id in &ids {
        let id2 = id.clone();
        let order = with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let row: Option<(Value,)> = sqlx::query_as(
                    r#"SELECT row_to_json(o) FROM "Order" o
                       WHERE o.tenant_id=$1::uuid AND o.id::text=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&id2)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(row.map(|r| r.0))
            })
        })
        .await?
        .ok_or_else(|| ApiError::not_found(format!("Order {id} not found")))?;
        let booked = p
            .steadfast_book(&c, steadfast_payload(&order))
            .await
            .map_err(perr)?;
        results.push(json!({"orderId": id, "ok": true, "consignment": booked}));
    }
    Ok(Json(json!({"results": results})))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn payload_caps_and_strips() {
        let o = json!({"displayId": "INV{1}", "total": 810.45,
            "shippingAddress": {"name": "A;B", "phone": "017", "address": "Dhaka"}});
        let p = steadfast_payload(&o);
        assert_eq!(p["invoice"], "INV1");
        assert_eq!(p["recipient_name"], "AB");
        assert_eq!(p["cod_amount"], 810.45);
    }
}
