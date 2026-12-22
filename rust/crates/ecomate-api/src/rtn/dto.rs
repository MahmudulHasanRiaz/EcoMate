//! DTOs + error (Node dto/create-return-order.dto.ts).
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
use std::collections::HashSet;
use uuid::Uuid;

/// Authenticated actor (Node RtnActor {userId,email}).
#[derive(Debug, Clone, Default)]
pub struct RtnActorContext(pub Option<String>, pub Option<String>);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnOrderItem {
    pub order_item_id: Option<String>,
    pub quantity: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReturnOrderBody {
    pub items: Option<Vec<ReturnOrderItem>>,
    pub reason: Option<String>,
    pub adjust_original_discount: Option<f64>,
    pub adjust_original_discount_type: Option<String>,
    pub adjust_original_shipping_charge: Option<f64>,
    #[allow(dead_code)] // read by rtn.create closure leg (501)
    pub deliver_remaining_immediately: Option<bool>,
}

/// CreateReturnOrderDto class-validator rules, then the
/// service's request-level duplicate/quantity checks.
pub fn validate_create(body: &CreateReturnOrderBody) -> Result<(), ApiError> {
    let items = body
        .items
        .as_ref()
        .ok_or_else(|| ApiError::bad("items must be an array"))?;
    if items.is_empty() {
        return Err(ApiError::bad("items should not be empty"));
    }
    for item in items {
        match &item.order_item_id {
            Some(id) if Uuid::parse_str(id).is_ok() => {}
            _ => return Err(ApiError::bad("orderItemId must be a UUID")),
        }
        match item.quantity {
            Some(q) if q.fract() == 0.0 => {}
            _ => {
                return Err(ApiError::bad("quantity must be an integer number"));
            }
        }
        if item.quantity.is_some_and(|q| q < 1.0) {
            return Err(ApiError::bad("quantity must not be less than 1"));
        }
    }
    if let Some(r) = &body.reason
        && r.chars().count() > 500
    {
        return Err(ApiError::bad(
            "reason must be shorter than or equal to 500 characters",
        ));
    }
    if let Some(d) = body.adjust_original_discount {
        if !d.is_finite() {
            return Err(ApiError::bad(
                "adjustOriginalDiscount must be a number conforming to the specified constraints",
            ));
        }
        if d < 0.0 {
            return Err(ApiError::bad(
                "adjustOriginalDiscount must not be less than 0",
            ));
        }
    }
    if let Some(t) = &body.adjust_original_discount_type
        && t != "flat"
        && t != "percentage"
    {
        return Err(ApiError::bad(
            "adjustOriginalDiscountType must be one of the following values: flat, percentage",
        ));
    }
    if let Some(s) = body.adjust_original_shipping_charge {
        if !s.is_finite() {
            return Err(ApiError::bad(
                "adjustOriginalShippingCharge must be a number conforming to the specified constraints",
            ));
        }
        if s < 0.0 {
            return Err(ApiError::bad(
                "adjustOriginalShippingCharge must not be less than 0",
            ));
        }
    }
    // Service request-level checks (createFromPartialOrder).
    let mut seen = HashSet::new();
    for item in items {
        let id = item.order_item_id.as_deref().unwrap_or("");
        if !seen.insert(id.to_string()) {
            return Err(ApiError::bad(
                "Duplicate item lines are not allowed — combine quantities into one line.",
            ));
        }
        if item.quantity.is_none_or(|q| q.fract() != 0.0 || q <= 0.0) {
            return Err(ApiError::bad(
                "Return quantity must be a positive whole number.",
            ));
        }
    }
    Ok(())
}

/// Node deriveRtnDisplayId: ORD-xxx -> RTN-xxx.
pub fn derive_rtn_display_id(original: &str) -> String {
    match original.strip_prefix("ORD-") {
        Some(rest) => format!("RTN-{rest}"),
        None => format!("RTN-{original}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn item(id: &str, q: f64) -> ReturnOrderItem {
        ReturnOrderItem {
            order_item_id: Some(id.into()),
            quantity: Some(q),
        }
    }
    #[test]
    fn create_validation() {
        let id = "550e8400-e29b-41d4-a716-446655440000";
        let ok = CreateReturnOrderBody {
            items: Some(vec![item(id, 2.0)]),
            ..Default::default()
        };
        assert!(validate_create(&ok).is_ok());
        let dup = CreateReturnOrderBody {
            items: Some(vec![item(id, 1.0), item(id, 1.0)]),
            ..Default::default()
        };
        assert!(validate_create(&dup).is_err());
        assert!(validate_create(&CreateReturnOrderBody::default()).is_err());
        assert_eq!(derive_rtn_display_id("ORD-123"), "RTN-123");
    }
}
