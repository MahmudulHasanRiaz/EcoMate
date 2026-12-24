//! Wave 24 inbox_extra: visitor chat-media upload + visitor
//! catalog order. Catalog legs exact through snapshot
//! validation, idempotent prior return, live reprice and exact
//! total; order creation itself is a named conditional 501
//! seam (OrdersService.create with skipGuestCheckoutValidation
//! + conversation customer link has no Rust seam — the guest
//!   handler would clear customerId and run guest validation,
//!   diverging from Node, so it is never faked).

use std::str::FromStr;
use std::sync::Arc;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::handlers::{ApiErr, err_response, public_tenant, visitor_conversation, website_enabled};
use super::repo;
use crate::inbox::chat_upload::{file_and_fields, store_chat_media};
use crate::inbox::{InboxState, website_chat_entitled};
use crate::tenant_middleware::TenantContext;

const WEBSITE_OFF: &str = "Website live chat is not available for this store";

/// POST /api/inbox/public/website/conversations/{p1}/upload
pub async fn visitor_upload(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = "/api/inbox/public/website/conversations/upload";
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let Some((file, fields)) = file_and_fields(&content_type, &body) else {
        return err_response(&HttpError::bad_request("No file uploaded"), path);
    };
    let tid = match public_tenant(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let token = fields.get("visitorToken").cloned().unwrap_or_default();
    if let Err(e) = visitor_conversation(&state, tid, &id, &token).await {
        return err_response(&e, path);
    }
    match website_enabled(&state, tid, website_chat_entitled(&ctx)).await {
        Ok(true) => {}
        Ok(false) => return err_response(&HttpError::forbidden(WEBSITE_OFF), path),
        Err(e) => return err_response(&e, path),
    }
    let uploaded_by = format!("visitor:{id}");
    match store_chat_media(&state, tid, &id, file, &uploaded_by).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => err_response(&e, path),
    }
}

fn dec(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => Decimal::from_str(&n.to_string()).ok(),
        Value::String(s) => Decimal::from_str(s.trim()).ok(),
        _ => None,
    }
}

/// POST /api/inbox/public/website/conversations/{p1}/catalog-order
pub async fn visitor_catalog_order(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/catalog-order";
    let tid = match public_tenant(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let token = body["visitorToken"].as_str().unwrap_or_default();
    if let Err(e) = visitor_conversation(&state, tid, &id, token).await {
        return err_response(&e, path);
    }
    match website_enabled(&state, tid, website_chat_entitled(&ctx)).await {
        Ok(true) => {}
        Ok(false) => return err_response(&HttpError::forbidden(WEBSITE_OFF), path),
        Err(e) => return err_response(&e, path),
    }
    let message_id = body["messageId"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    if message_id.is_empty() {
        return err_response(&HttpError::bad_request("messageId is required"), path);
    }
    let client_order_id = body["clientOrderId"]
        .as_str()
        .map(|s| s.trim().chars().take(100).collect::<String>())
        .filter(|s| !s.is_empty());
    let items_in = body["items"].as_array().cloned().unwrap_or_default();
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            catalog_tx(
                conn,
                &tenant_id,
                &id,
                &message_id,
                client_order_id.as_deref(),
                &items_in,
            )
            .await
        })
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

fn bad(m: &str) -> ApiErr {
    ApiErr(HttpError::bad_request(m.to_string()))
}

async fn catalog_tx(
    conn: &mut sqlx::PgConnection,
    tid: &str,
    conversation_id: &str,
    message_id: &str,
    client_order_id: Option<&str>,
    items_in: &[Value],
) -> Result<Value, ApiErr> {
    let metadata: Option<Value> = sqlx::query_scalar(
        "SELECT metadata FROM \"InboxMessage\" \
         WHERE tenant_id = $1::uuid AND \"conversationId\" = $2 AND id = $3 LIMIT 1",
    )
    .bind(tid)
    .bind(conversation_id)
    .bind(message_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|e| ApiErr(repo::db_err(e)))?;
    let Some(metadata) = metadata else {
        return Err(ApiErr(HttpError::not_found("Catalog message not found")));
    };
    let snapshot = metadata["catalog"]["products"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if snapshot.is_empty() {
        return Err(bad("That message has no catalog"));
    }
    if items_in.is_empty() || items_in.len() > 20 {
        return Err(bad("Pick 1–20 items to order"));
    }
    if let Some(coid) = client_order_id {
        let escaped = format!(
            "%catalog-order:{}%",
            coid.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        let prior: Option<(String, Option<String>, String)> = sqlx::query_as(
            "SELECT id, \"displayId\", total::text FROM \"Order\" \
             WHERE tenant_id = $1::uuid AND \"officeNotes\" LIKE $2 ESCAPE '\\' \
             ORDER BY \"createdAt\" ASC, id ASC LIMIT 1",
        )
        .bind(tid)
        .bind(&escaped)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| ApiErr(repo::db_err(e)))?;
        if let Some((order_id, display_id, total)) = prior {
            return Ok(json!({
                "orderId": order_id, "displayId": display_id,
                "total": total, "duplicate": true,
            }));
        }
    }
    // Snapshot validation (Node order: product, qty, variant, price).
    struct Item {
        product_id: String,
        variant_id: Option<String>,
        quantity: i64,
        price: Decimal,
    }
    let mut items: Vec<Item> = Vec::new();
    for raw in items_in {
        let product_id = raw["productId"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_string();
        let Some(snap) = snapshot
            .iter()
            .find(|p| p["productId"].as_str() == Some(product_id.as_str()))
        else {
            return Err(bad("A selected product is not in this catalog"));
        };
        let quantity = raw["quantity"].as_f64().unwrap_or(0.0).floor() as i64;
        if !(1..=999).contains(&quantity) {
            return Err(bad("Quantity must be 1–999"));
        }
        let variant_id = raw["variantId"]
            .as_str()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let mut price = dec(&snap["price"]);
        if let Some(vid) = &variant_id {
            let variants = snap["variants"].as_array().cloned().unwrap_or_default();
            let Some(m) = variants
                .iter()
                .find(|v| v["variantId"].as_str() == Some(vid.as_str()))
            else {
                return Err(bad("A selected variant is not in this catalog"));
            };
            price = dec(&m["price"]);
        }
        let Some(price) = price.filter(|p| *p >= Decimal::ZERO) else {
            return Err(bad("Invalid product price"));
        };
        items.push(Item {
            product_id,
            variant_id,
            quantity,
            price,
        });
    }
    // Live reprice: product active, variant active + product match.
    let ids: Vec<String> = items.iter().map(|i| i.product_id.clone()).collect();
    type LiveRow = (String, Option<String>, Option<String>, Option<String>);
    let live: Vec<LiveRow> = sqlx::query_as(
        "SELECT id, \"salePrice\"::text, \"effectivePrice\"::text, \"basePrice\"::text \
         FROM \"Product\" WHERE tenant_id = $1::uuid AND id = ANY($2::text[]) \
         AND \"isActive\" = true",
    )
    .bind(tid)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| ApiErr(repo::db_err(e)))?;
    let mut total = Decimal::ZERO;
    for item in &mut items {
        let Some(row) = live.iter().find(|r| r.0 == item.product_id) else {
            return Err(bad("A selected product is no longer available"));
        };
        if let Some(vid) = &item.variant_id {
            let v: Option<(Option<String>, Option<String>)> = sqlx::query_as(
                "SELECT \"salePrice\"::text, price::text FROM \"ProductVariant\" \
                 WHERE tenant_id = $1::uuid AND id = $2 AND \"productId\" = $3 \
                 AND \"isActive\" = true LIMIT 1",
            )
            .bind(tid)
            .bind(vid)
            .bind(&item.product_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| ApiErr(repo::db_err(e)))?;
            let Some((sale, price)) = v else {
                return Err(bad("A selected variant is no longer available"));
            };
            if let Some(p) = sale
                .as_deref()
                .and_then(|s| Decimal::from_str(s).ok())
                .or_else(|| price.as_deref().and_then(|s| Decimal::from_str(s).ok()))
            {
                item.price = p;
            }
        } else if let Some(p) = [&row.1, &row.2, &row.3]
            .into_iter()
            .flatten()
            .find_map(|s| Decimal::from_str(s).ok())
        {
            item.price = p;
        }
        total += item.price * Decimal::from(item.quantity);
    }
    let _ = total;
    Err(ApiErr(HttpError::new(
        501,
        "not yet ported: catalog order-create seam (OrdersService.create \
         with skipGuestCheckoutValidation and conversation customer link)",
    )))
}
