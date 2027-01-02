//! Addresses + checkout-leads handlers (wave 2). Node messages
//! exact where extracted (main 69d487c).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::response::Response;
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::orders::normalize_phone;
use serde_json::{Value, json};

use super::create::OrderActor;
use super::handlers::{ApiErr, OrdersState, err_response_pub};
use super::handlers_write::{ids_from, parse_id, run};
use super::repo_write::{self as rw, Col};
use crate::tenant_middleware::TenantContext;

// Real Address columns only (schema.prisma model Address / Node
// CreateAddressDto): label, fullName, phoneNumber, street, city,
// state, zipCode, country. Phantom type/name/phone/address/area/
// district/division/postalCode/customerId 500d any create sending them.
const ADDRESS_COLS: &[(&str, &str, Col)] = &[
    ("userId", "userId", Col::Text),
    ("customerProfileId", "customerProfileId", Col::Text),
    ("label", "label", Col::Text),
    ("fullName", "fullName", Col::Text),
    ("phoneNumber", "phoneNumber", Col::Text),
    ("street", "street", Col::Text),
    ("city", "city", Col::Text),
    ("state", "state", Col::Text),
    ("zipCode", "zipCode", Col::Text),
    ("country", "country", Col::Text),
    ("isDefault", "isDefault", Col::Bool),
];

fn actor_user(actor: &Option<Extension<OrderActor>>) -> Result<String, HttpError> {
    actor
        .as_ref()
        .and_then(|Extension(a)| a.user_id.clone())
        .ok_or_else(|| HttpError::unauthorized("Unauthorized"))
}

/// GET /api/addresses (own-scoped)
pub async fn list_addresses(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::user_addresses(conn, tid, &user_id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        Ok(Value::Array(rows))
    })
    .await
}

/// GET /api/addresses/:id (own-scoped)
pub async fn get_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::user_addresses(conn, tid, &user_id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        rows.into_iter()
            .find(|a| a["id"].as_str() == Some(&id.to_string()))
            .ok_or_else(|| HttpError::not_found("Address not found"))
    })
    .await
}

/// POST /api/addresses
pub async fn create_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Json(mut body): Json<Value>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    body["userId"] = json!(user_id);
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(
                async move { rw::insert_row(conn, "\"Address\"", tid, &body, ADDRESS_COLS).await },
            )
        })
        .await
        .map_err(|ApiErr(e)| e)
    })
    .await
}

/// PUT /api/addresses/:id (own-scoped check first)
pub async fn update_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let owned = rw::user_addresses(conn, tid, &user_id).await?;
                if !owned
                    .iter()
                    .any(|a| a["id"].as_str() == Some(&id.to_string()))
                {
                    return Err(ApiErr(HttpError::not_found("Address not found")));
                }
                rw::patch_row(conn, "\"Address\"", tid, id, &body, ADDRESS_COLS).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Address not found"))
    })
    .await
}

/// DELETE /api/addresses/:id
pub async fn delete_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        let done = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let owned = rw::user_addresses(conn, tid, &user_id).await?;
                if !owned
                    .iter()
                    .any(|a| a["id"].as_str() == Some(&id.to_string()))
                {
                    return Ok::<_, ApiErr>(false);
                }
                rw::delete_row(conn, "\"Address\"", tid, id).await
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?;
        if !done {
            return Err(HttpError::not_found("Address not found"));
        }
        Ok(json!({ "message": "Address deleted" }))
    })
    .await
}

/// PATCH /api/addresses/:id/default
pub async fn set_default_address(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
) -> Response {
    let user_id = match actor_user(&actor) {
        Ok(u) => u,
        Err(e) => return err_response_pub(&e, "/api/addresses"),
    };
    run(state.clone(), &ctx, "/api/addresses", |tid| async move {
        let id = parse_id(&id, "Address")?;
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move { rw::set_default_address(conn, tid, &user_id, id).await })
        })
        .await
        .map_err(|ApiErr(e)| e)?
        .ok_or_else(|| HttpError::not_found("Address not found"))
    })
    .await
}

const LEAD_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("phone", "phone", Col::Text),
    ("email", "email", Col::Text),
    ("status", "status", Col::Text),
    ("assignedToId", "assignedToId", Col::Text),
    ("items", "items", Col::Json),
    ("address", "address", Col::Json),
];

/// GET /api/checkout-leads
pub async fn list_leads(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            let rows = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::list_rows(conn, "\"CheckoutLead\"", tid).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            Ok(Value::Array(rows))
        },
    )
    .await
}

/// GET /api/checkout-leads/summary
pub async fn lead_summary(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads/summary",
        |tid| async move {
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::lead_summary(conn, tid).await })
            })
            .await
            .map_err(|ApiErr(e)| e)
        },
    )
    .await
}

/// GET /api/checkout-leads/:id
pub async fn get_lead(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            let id = parse_id(&id, "Checkout lead")?;
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::get_row(conn, "\"CheckoutLead\"", tid, id).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?
            .ok_or_else(|| HttpError::not_found("Checkout lead not found"))
        },
    )
    .await
}

/// One phone behavior everywhere (Classic checkout backend):
/// accept +880/880/01/1… with spaces/dashes/hyphens, store +880…;
/// a present-but-invalid phone is rejected, never stored raw.
fn normalize_lead_phone(body: &mut Value) -> Result<(), HttpError> {
    if let Some(raw) = body.get("phone").and_then(Value::as_str) {
        let raw = raw.trim();
        if raw.is_empty() {
            body["phone"] = Value::Null;
        } else {
            let normalized = normalize_phone(raw).ok_or_else(|| {
                HttpError::bad_request(
                    "Invalid Bangladeshi phone number format. Use 01XXXXXXXXX or +8801XXXXXXXXX.",
                )
            })?;
            body["phone"] = Value::String(normalized);
        }
    }
    Ok(())
}

/// POST /api/checkout-leads (upsert-by-phone leg remaining; insert)
pub async fn create_lead(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(mut body): Json<Value>,
) -> Response {
    if let Err(e) = normalize_lead_phone(&mut body) {
        return err_response_pub(&e, "/api/checkout-leads");
    }
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move {
                    rw::insert_row(conn, "\"CheckoutLead\"", tid, &body, LEAD_COLS).await
                })
            })
            .await
            .map_err(|ApiErr(e)| e)
        },
    )
    .await
}

/// PATCH /api/checkout-leads/:id/status {status}
pub async fn update_lead_status(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    if let Err(e) = normalize_lead_phone(&mut body) {
        return err_response_pub(&e, "/api/checkout-leads");
    }
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads",
        |tid| async move {
            let id = parse_id(&id, "Checkout lead")?;
            with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move {
                    rw::patch_row(conn, "\"CheckoutLead\"", tid, id, &body, LEAD_COLS).await
                })
            })
            .await
            .map_err(|ApiErr(e)| e)?
            .ok_or_else(|| HttpError::not_found("Checkout lead not found"))
        },
    )
    .await
}

/// PATCH /api/checkout-leads/:id/assign {assignedToId}
pub async fn assign_lead(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    update_lead_status(State(state), Extension(ctx), Path(id), Json(body)).await
}

/// POST /api/checkout-leads/bulk/assign {ids, assignedToId}
pub async fn bulk_assign_leads(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(mut body): Json<Value>,
) -> Response {
    if let Err(e) = normalize_lead_phone(&mut body) {
        return err_response_pub(&e, "/api/checkout-leads");
    }
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads/bulk/assign",
        |tid| async move {
            let ids = ids_from(&body);
            let count = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(
                    async move { rw::bulk_patch_leads(conn, tid, &ids, &body, LEAD_COLS).await },
                )
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            Ok(json!({ "success": true, "count": count }))
        },
    )
    .await
}

/// POST /api/checkout-leads/bulk/status {ids, status}
pub async fn bulk_status_leads(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    bulk_assign_leads(State(state), Extension(ctx), Json(body)).await
}

/// Lead item (storefront shape productId/variantId/comboId or
/// bridge shape id/sku/name) -> CreateOrderDto item. Catalog ids
/// re-price server-side in create; name-only lines become staff
/// manual items at the captured price.
fn lead_item(it: &Value) -> Option<Value> {
    let s = |k: &str| {
        it.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let quantity = it
        .get("quantity")
        .and_then(Value::as_i64)
        .or_else(|| it.get("qty").and_then(Value::as_i64))
        .unwrap_or(1)
        .clamp(1, 9999);
    let price = it
        .get("price")
        .and_then(Value::as_f64)
        .filter(|p| p.is_finite() && *p >= 0.0)
        .unwrap_or(0.0);
    let product_id = s("productId");
    let variant_id = s("variantId");
    let combo_id = s("comboId");
    if product_id.is_some() || variant_id.is_some() || combo_id.is_some() {
        return Some(json!({
            "productId": product_id, "variantId": variant_id,
            "comboId": combo_id,
            "comboSelection": it.get("comboSelection").cloned(),
            "customization": it.get("customization").cloned(),
            "quantity": quantity, "price": price,
        }));
    }
    // Bridge/manual line: needs a name to sell.
    let name = s("name").or_else(|| s("manualName"))?;
    Some(json!({
        "quantity": quantity, "price": price,
        "isManual": true, "manualName": name,
        "cost": it.get("cost").cloned(),
    }))
}

fn lead_payment_option(raw: Option<&str>) -> Option<&'static str> {
    match raw.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("cod" | "cash_on_delivery" | "cash on delivery") => Some("CASH_ON_DELIVERY"),
        Some("full_payment" | "full" | "prepaid") => Some("FULL_PAYMENT"),
        Some("partial_payment" | "partial") => Some("PARTIAL_PAYMENT"),
        _ => None,
    }
}

/// POST /api/checkout-leads/:id/convert (wave 28): build the
/// order from the lead through the native order-create legs
/// (customer find-or-create, stock reserve, lead CONVERTED by
/// phone), then pin this lead to the created order. Already
/// converted = idempotent return, never a second order. Body
/// may override items/shipping/discount/coupon/payment fields.
pub async fn convert_lead(
    State(state): State<Arc<OrdersState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<OrderActor>>,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> Response {
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let held_features: std::collections::HashSet<String> = ctx
        .record
        .features
        .clone()
        .unwrap_or_default()
        .into_iter()
        .collect();
    run(
        state.clone(),
        &ctx,
        "/api/checkout-leads/convert",
        |tid| async move {
            let lead_id = parse_id(&id, "Checkout lead")?;
            let lead = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                Box::pin(async move { rw::get_row(conn, "\"CheckoutLead\"", tid, lead_id).await })
            })
            .await
            .map_err(|ApiErr(e)| e)?
            .ok_or_else(|| HttpError::not_found("Checkout lead not found"))?;
            if lead["status"].as_str() == Some("CONVERTED")
                && let Some(order_id) = lead["convertedOrderId"].as_str()
            {
                return Ok(json!({
                    "orderId": order_id, "lead": lead,
                    "alreadyConverted": true,
                }));
            }
            // Items: body override wins, else the lead snapshot.
            let raw_items = body
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .or_else(|| lead["items"].as_array().cloned())
                .unwrap_or_default();
            let items: Vec<Value> = raw_items.iter().filter_map(lead_item).collect();
            if items.is_empty() {
                return Err(HttpError::bad_request(
                    "Checkout lead has no convertible items",
                ));
            }
            let phone = lead["phone"]
                .as_str()
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .ok_or_else(|| HttpError::bad_request("Checkout lead has no phone number"))?
                .to_string();
            // Normalize address variants into create's shape.
            let mut address = lead["address"].clone();
            if !address.is_object() {
                address = json!({});
            }
            if address.get("fullAddress").is_none() && address.get("address").is_none() {
                let line = ["line1", "line2"]
                    .iter()
                    .filter_map(|k| address[*k].as_str())
                    .filter(|v| !v.trim().is_empty())
                    .collect::<Vec<_>>()
                    .join(", ");
                if !line.is_empty() {
                    address["fullAddress"] = json!(line);
                }
            }
            if let Some(over) = body.get("shippingAddress").filter(|v| v.is_object()) {
                address = over.clone();
            }
            let pick = |k: &str| body.get(k).cloned().filter(|v| !v.is_null());
            let dto_json = json!({
                "items": items,
                "shippingCharge": pick("shippingCharge"),
                "selectedShippingOptionId": pick("selectedShippingOptionId"),
                "discount": pick("discount"),
                "discountType": pick("discountType"),
                "shippingAddress": address,
                "billingAddress": pick("billingAddress"),
                "customerNotes": pick("customerNotes"),
                "officeNotes": pick("officeNotes")
                    .or_else(|| Some(json!(format!("Converted from checkout lead {lead_id}")))),
                "guestName": lead["name"].clone(),
                "guestPhone": phone,
                "guestEmail": lead["email"].clone(),
                "couponCode": pick("couponCode"),
                "paymentOptionType": pick("paymentOptionType").or_else(|| {
                    lead_payment_option(lead["paymentMethod"].as_str())
                        .map(|v| json!(v))
                }),
                "gatewayCode": pick("gatewayCode"),
                "accountId": pick("accountId"),
                "partialAmount": pick("partialAmount"),
                "district": pick("district")
                    .or_else(|| lead["address"]["district"].clone().into()),
                "thana": pick("thana")
                    .or_else(|| lead["address"]["thana"].clone().into()),
                "trackingSessionId": lead["ctxId"].clone(),
                // One lead converts to one order, even when two
                // staff convert concurrently (the CONVERTED
                // pre-check above is check-then-act).
                "idempotencyKey": format!("lead-convert:{lead_id}"),
                "attribution": lead["payload"].clone(),
            });
            let dto: super::dto::CreateOrderDto = serde_json::from_value(dto_json)
                .map_err(|_| HttpError::bad_request("Checkout lead items are invalid"))?;
            let actor = actor
                .as_ref()
                .map(|Extension(a)| a.clone())
                .unwrap_or_default();
            let order = super::create::create_order(
                state.db.clone(),
                tid,
                dto,
                actor,
                String::new(),
                String::new(),
                held_features,
                // Staff lead conversion: no storefront website
                // context (lead carries no website tag yet —
                // Phase 7 landing/lead tagging). Dark = legacy.
                None,
                None,
            )
            .await?;
            let order_id = order["id"]
                .as_str()
                .ok_or_else(HttpError::internal)?
                .to_string();
            // Pin THIS lead (create's phone leg may have missed it
            // after the supersede leg, or matched a sibling lead).
            let updated = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
                let order_id = order_id.clone();
                Box::pin(async move {
                    sqlx::query(
                        "UPDATE \"CheckoutLead\" SET status='CONVERTED', \
                         \"convertedOrderId\"=$3, \
                         \"convertedAt\"=(now() AT TIME ZONE 'UTC'), \
                         \"updatedAt\"=(now() AT TIME ZONE 'UTC') \
                         WHERE tenant_id=$1::uuid AND id=$2",
                    )
                    .bind(tid)
                    .bind(lead_id.to_string())
                    .bind(&order_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(|_| ApiErr(HttpError::internal()))?;
                    rw::get_row(conn, "\"CheckoutLead\"", tid, lead_id).await
                })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            Ok(json!({
                "order": order, "orderId": order_id, "lead": updated,
            }))
        },
    )
    .await
}

#[cfg(test)]
mod lead_phone_tests {
    use super::normalize_lead_phone;
    use serde_json::json;

    #[test]
    fn lead_phone_country_code_dash_normalizes() {
        for raw in ["+880-1712-345678", "880 1712 345678", "01712-345678"] {
            let mut body = json!({ "phone": raw });
            assert!(normalize_lead_phone(&mut body).is_ok());
            assert_eq!(body["phone"], "+8801712345678");
        }
        let mut bad = json!({ "phone": "123" });
        assert!(normalize_lead_phone(&mut bad).is_err());
        let mut none = json!({ "name": "Rahim" });
        assert!(normalize_lead_phone(&mut none).is_ok());
    }
}
