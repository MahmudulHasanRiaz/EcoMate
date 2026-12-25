//! POS DTOs + error. Money number|string exact decimal text.
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
use serde_json::Value;
#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m.into()))
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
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
pub fn dec_text(v: &Option<Value>) -> Option<String> {
    match v {
        Some(Value::Number(n)) => Some(n.to_string()),
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    }
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct SaleLineDto {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub combo_id: Option<String>,
    pub combo_selection: Option<Value>,
    pub source_warehouse_id: Option<String>,
    pub quantity: Option<i64>,
    pub price: Option<Value>,
    pub discount: Option<Value>,
    pub discount_type: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentDto {
    pub method: Option<String>,
    pub amount: Option<Value>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct PosOrderDto {
    pub items: Option<Vec<SaleLineDto>>,
    pub payments: Option<Vec<PaymentDto>>,
    pub customer_id: Option<String>,
    pub guest_name: Option<String>,
    pub guest_phone: Option<String>,
    pub discount: Option<Value>,
    pub discount_type: Option<String>,
    pub delivery_method: Option<String>,
    pub delivery_address: Option<String>,
    pub shipping_address: Option<Value>,
    pub billing_address: Option<Value>,
    pub channel: Option<String>,
    pub channel_entity: Option<String>,
    pub source_slug: Option<String>,
    pub acquisition_type: Option<String>,
    pub sales_channel: Option<String>,
    pub notes: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCustomerDto {
    pub phone_number: Option<String>,
    pub first_name: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductListQuery {
    pub search: Option<String>,
    pub category_id: Option<String>,
    pub barcode: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub showroom_id: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateItemDto {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub quantity: Option<i64>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateStockDto {
    pub items: Option<Vec<ValidateItemDto>>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailabilityQuery {
    pub variant_id: Option<String>,
    pub showroom_id: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferItemDto {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub source_warehouse_id: Option<String>,
    pub quantity: Option<i64>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferDto {
    pub items: Option<Vec<TransferItemDto>>,
    pub order_id: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSessionDto {
    pub showroom_id: Option<String>,
    pub opening_balance: Option<Value>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseSessionDto {
    pub closing_balance: Option<Value>,
    pub notes: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveQuery {
    pub showroom_id: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct CustomerQuery {
    pub phone: Option<String>,
}
