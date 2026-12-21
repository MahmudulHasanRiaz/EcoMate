//! Thin handlers. Sale maths validation real (exact poisha);
//! order/session DB legs honest 501 (HR-POS-COVERAGE.md).

use axum::{Json, http::StatusCode};
use ecomate_domain::pos::{PosPayment, SaleLine, sale_totals, validate_payments_exact};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::str::FromStr;

use super::dto::PosOrderDto;

/// Placeholder until parity leg lands.
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (wave 2 lane B skeleton)" })),
    )
}

fn bad_request(message: String) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "statusCode": 400, "message": message })),
    )
}

fn dec(s: &str) -> Result<Decimal, (StatusCode, Json<Value>)> {
    Decimal::from_str(s).map_err(|_| bad_request("amount must be a valid decimal".into()))
}

/// POST /api/pos/orders — totals + exact-payment validation
/// real; stock/order/payment insert legs honest 501.
pub(crate) async fn create_order(
    Json(dto): Json<PosOrderDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    let mut lines = Vec::with_capacity(dto.items.len());
    for item in &dto.items {
        lines.push(SaleLine {
            item_id: item.item_id.clone(),
            unit_price: dec(&item.unit_price)?,
            quantity: item.quantity,
            discount: match &item.discount {
                Some(s) => dec(s)?,
                None => Decimal::ZERO,
            },
        });
    }
    let order_discount = match &dto.discount {
        Some(s) => dec(s)?,
        None => Decimal::ZERO,
    };
    let totals = sale_totals(&lines, order_discount).map_err(|e| bad_request(e.to_string()))?;
    let mut payments = Vec::new();
    for p in dto.payments.as_deref().unwrap_or(&[]) {
        payments.push(PosPayment {
            method: p.method.clone(),
            amount: dec(&p.amount)?,
        });
    }
    validate_payments_exact(&payments, totals.total).map_err(|e| bad_request(e.to_string()))?;
    Ok(not_yet().await)
}
