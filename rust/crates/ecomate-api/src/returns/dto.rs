//! DTOs + error (Node dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde_json::Value;

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
#[allow(dead_code)]
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub order_id: Option<String>,
    pub status: Option<String>,
    #[serde(rename = "type")]
    pub return_type: Option<String>,
    pub source: Option<String>,
    pub courier: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub exchange_order_id: Option<String>,
    pub search: Option<String>,
    pub page: Option<String>,
    pub limit: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkRefundBody {
    pub refund_id: Option<String>,
}

pub fn escape_like(v: &str) -> String {
    v.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Node wall(): ISO instant -> UTC wall-time text for TIMESTAMP(3).
pub fn wall(iso: &str) -> Option<String> {
    let parsed =
        time::OffsetDateTime::parse(iso, &time::format_description::well_known::Rfc3339).ok()?;
    let utc = parsed.to_offset(time::UtcOffset::UTC);
    utc.format(&time::macros::format_description!(
        "[year]-[month]-[day] [hour]:[minute]:[second].[subsecond digits:3]"
    ))
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wall_and_escape() {
        assert_eq!(
            wall("2026-12-22T06:00:00+06:00").as_deref(),
            Some("2026-12-22 00:00:00.000")
        );
        assert_eq!(escape_like("a%b_c"), "a\\%b\\_c");
    }
}

// ---- create / mark-received / mark-damaged DTO validation ----
// Node dto/return.dto.ts class-validator shape. Raw items stay JSON
// for the service-layer shape guard (validateReturnItemsShape).

use std::str::FromStr;

fn field<'a>(b: &'a Value, k: &str) -> Option<&'a Value> {
    b.as_object().and_then(|o| o.get(k))
}
fn req_uuid(b: &Value, k: &str) -> Result<String, ApiError> {
    match field(b, k).and_then(Value::as_str) {
        Some(s) if uuid::Uuid::parse_str(s).is_ok() => Ok(s.to_string()),
        _ => Err(ApiError::bad(format!("{k} must be a UUID"))),
    }
}
fn opt_uuid(b: &Value, k: &str) -> Result<Option<String>, ApiError> {
    match field(b, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if uuid::Uuid::parse_str(s).is_ok() => Ok(Some(s.clone())),
        _ => Err(ApiError::bad(format!("{k} must be a UUID"))),
    }
}
fn opt_string_max(b: &Value, k: &str, max: usize) -> Result<Option<String>, ApiError> {
    match field(b, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if s.chars().count() > max {
                return Err(ApiError::bad(format!(
                    "{k} must be shorter than or equal to {max} characters"
                )));
            }
            Ok(Some(s.clone()))
        }
        _ => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
fn opt_enum(b: &Value, k: &str, vals: &[&str]) -> Result<Option<String>, ApiError> {
    match field(b, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if vals.contains(&s.as_str()) => Ok(Some(s.clone())),
        _ => Err(ApiError::bad(format!(
            "{k} must be one of the following values: {}",
            vals.join(", ")
        ))),
    }
}
fn opt_number(b: &Value, k: &str) -> Result<Option<rust_decimal::Decimal>, ApiError> {
    match field(b, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => rust_decimal::Decimal::from_str(&n.to_string())
            .map(Some)
            .map_err(|_| {
                ApiError::bad(format!(
                    "{k} must be a number conforming to the specified constraints"
                ))
            }),
        _ => Err(ApiError::bad(format!(
            "{k} must be a number conforming to the specified constraints"
        ))),
    }
}
fn validate_return_items_dto(items: &Value) -> Result<(), ApiError> {
    let arr = items
        .as_array()
        .ok_or_else(|| ApiError::bad("items must be an array"))?;
    for it in arr {
        req_uuid(it, "productId")?;
        opt_uuid(it, "variantId")?;
        match field(it, "quantity").and_then(Value::as_i64) {
            Some(q) if q >= 1 => {}
            Some(_) => return Err(ApiError::bad("quantity must not be less than 1")),
            None => return Err(ApiError::bad("quantity must be an integer number")),
        }
        match field(it, "damagedQuantity") {
            None | Some(Value::Null) => {}
            Some(v) => match v.as_i64() {
                Some(q) if q >= 0 => {}
                Some(_) => {
                    return Err(ApiError::bad("damagedQuantity must not be less than 0"));
                }
                None => {
                    return Err(ApiError::bad("damagedQuantity must be an integer number"));
                }
            },
        }
    }
    Ok(())
}

pub struct CreateReturnBody {
    pub order_id: String,
    pub typ: String,
    pub items: Value,
    pub reason: Option<String>,
    pub source: Option<String>,
    pub courier: Option<String>,
    pub courier_return_id: Option<String>,
    pub courier_status: Option<String>,
    pub exchange_order_id: Option<String>,
    pub shipping_adjustment: rust_decimal::Decimal,
    pub discount_adjustment: rust_decimal::Decimal,
    pub mark_original_delivered: Option<bool>,
}

pub fn validate_create(body: &Value) -> Result<CreateReturnBody, ApiError> {
    let order_id = req_uuid(body, "orderId")?;
    let typ = opt_enum(body, "type", &["FULL", "PARTIAL", "EXCHANGE"])?.ok_or_else(|| {
        ApiError::bad("type must be one of the following values: FULL, PARTIAL, EXCHANGE")
    })?;
    let items = match field(body, "items") {
        None | Some(Value::Null) => Value::Array(vec![]),
        Some(v) => {
            validate_return_items_dto(v)?;
            v.clone()
        }
    };
    let mark_original_delivered = match field(body, "markOriginalDelivered") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        _ => {
            return Err(ApiError::bad(
                "markOriginalDelivered must be a boolean value",
            ));
        }
    };
    Ok(CreateReturnBody {
        order_id,
        typ,
        items,
        reason: opt_string_max(body, "reason", 500)?,
        source: opt_enum(body, "source", &["STAFF", "COURIER", "EXCHANGE"])?,
        courier: opt_string_max(body, "courier", 40)?,
        courier_return_id: opt_string_max(body, "courierReturnId", 120)?,
        courier_status: opt_string_max(body, "courierStatus", 120)?,
        exchange_order_id: opt_uuid(body, "exchangeOrderId")?,
        shipping_adjustment: opt_number(body, "shippingAdjustment")?
            .unwrap_or(rust_decimal::Decimal::ZERO),
        discount_adjustment: opt_number(body, "discountAdjustment")?
            .unwrap_or(rust_decimal::Decimal::ZERO),
        mark_original_delivered,
    })
}

/// MarkReceivedDto: optional items.
pub fn validate_mark_received(body: &Value) -> Result<Option<Value>, ApiError> {
    match field(body, "items") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            validate_return_items_dto(v)?;
            Ok(Some(v.clone()))
        }
    }
}

/// MarkDamagedDto: required items (DamageItemDto, no damagedQuantity).
pub fn validate_mark_damaged(body: &Value) -> Result<Vec<(String, Option<String>, i64)>, ApiError> {
    let items = field(body, "items").ok_or_else(|| ApiError::bad("items must be an array"))?;
    let arr = items
        .as_array()
        .ok_or_else(|| ApiError::bad("items must be an array"))?;
    let mut out = Vec::new();
    for it in arr {
        let product_id = req_uuid(it, "productId")?;
        let variant_id = opt_uuid(it, "variantId")?;
        let quantity = match field(it, "quantity").and_then(Value::as_i64) {
            Some(q) if q >= 1 => q,
            Some(_) => return Err(ApiError::bad("quantity must not be less than 1")),
            None => return Err(ApiError::bad("quantity must be an integer number")),
        };
        out.push((product_id, variant_id, quantity));
    }
    Ok(out)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod create_tests {
    use super::*;
    use serde_json::json;
    const OID: &str = "11111111-1111-4111-8111-111111111111";
    const PID: &str = "22222222-2222-4222-8222-222222222222";

    #[test]
    fn create_dto_validation() {
        let ok = validate_create(&json!({
            "orderId": OID, "type": "PARTIAL",
            "items": [{"productId": PID, "quantity": 1}],
            "shippingAdjustment": -50.5, "markOriginalDelivered": false
        }))
        .unwrap();
        assert_eq!(ok.typ, "PARTIAL");
        assert!(validate_create(&json!({"orderId": "x", "type": "FULL"})).is_err());
        assert!(validate_create(&json!({"orderId": OID, "type": "X"})).is_err());
        assert!(
            validate_create(&json!({"orderId": OID, "type": "FULL",
                "items": [{"productId": PID, "quantity": 0}]}))
            .is_err()
        );
        assert!(
            validate_create(&json!({"orderId": OID, "type": "FULL", "reason": "x".repeat(501)}))
                .is_err()
        );
    }

    #[test]
    fn mark_damaged_dto_validation() {
        assert!(validate_mark_damaged(&json!({})).is_err());
        let ok = validate_mark_damaged(&json!({
            "items": [{"productId": PID, "quantity": 2}]
        }))
        .unwrap();
        assert_eq!(ok[0].2, 2);
    }
}
