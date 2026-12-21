//! Thin handlers. Pure endpoints real; DB legs honest 501 until
//! SQL parity lands (coverage doc).

use axum::{Json, http::StatusCode};
use ecomate_domain::settlement::{
    AmountType, COMMISSIONABLE_PURPOSES, CommissionRule, ValueBasis, calculate_commission,
};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::str::FromStr;

use super::dto::PreviewRuleDto;

/// Placeholder until parity leg lands.
pub(crate) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "message": "not yet ported (Batch 4 lane B skeleton)" })),
    )
}

/// GET /api/hr/commissions/v2/purposes — Node list, exact.
pub(crate) async fn purposes() -> Json<Value> {
    Json(json!({ "data": COMMISSIONABLE_PURPOSES }))
}

/// POST /api/hr/commissions/v2/rules/preview — pure commission math.
/// Response shape provisional until Node DTO verified (coverage doc).
pub(crate) async fn preview_rule(
    Json(dto): Json<PreviewRuleDto>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let parse = |s: &str| {
        Decimal::from_str(s).map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "statusCode": 400, "message": "invalid money amount" })),
            )
        })
    };
    let rule = CommissionRule {
        amount_type: if dto.amount_type == "fixed" {
            AmountType::Fixed
        } else {
            AmountType::Percentage
        },
        amount: parse(&dto.amount)?,
        value_basis: ValueBasis::parse(dto.value_basis.as_deref().unwrap_or("order_total")),
        min_order_amount: dto.min_order_amount.as_deref().map(parse).transpose()?,
        cap_per_order: dto.cap_per_order.as_deref().map(parse).transpose()?,
    };
    let total = parse(&dto.order_total)?;
    let subtotal = dto
        .order_subtotal
        .as_deref()
        .map(parse)
        .transpose()?
        .unwrap_or(total);
    Ok(Json(match calculate_commission(&rule, total, subtotal) {
        Some(r) => json!({
            "qualifies": true,
            "amountPoisha": r.amount_poisha.to_string(),
            "sourcePoisha": r.source_poisha.to_string(),
            "capApplied": r.cap_applied,
        }),
        None => json!({ "qualifies": false }),
    }))
}
