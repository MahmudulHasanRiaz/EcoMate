//! Payments/gateways request shapes + API error.
//! Node evidence: payments.controller.ts, gateway-config.controller.ts,
//! bkash-pgw/piprapay controllers, CreatePaymentDto/VerifyPaymentDto
//! (orders/dto/order.dto.ts), bank-account.dto.ts (main, fetched
//! 2026-12-22). Money accepted as JSON number|string, parsed exact
//! via Decimal — never f64 arithmetic.

use std::str::FromStr;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Deserialize;
use serde_json::Value;

/// API error: Node-shaped body.
#[derive(Debug)]
pub struct ApiError(pub HttpError);

impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl ApiError {
    /// 400 Node message.
    pub fn bad(msg: impl Into<String>) -> Self {
        Self(HttpError::bad_request(msg))
    }
    /// 403 Node message.
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self(HttpError::forbidden(msg))
    }
    /// 404 Node message.
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self(HttpError::not_found(msg))
    }
    /// 409 Node message.
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self(HttpError::conflict(msg))
    }
    /// Honest conditional 501 (seam/provider leg only).
    pub fn not_ported(what: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("{what} not yet ported to Rust (payments seam leg)"),
        ))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}

/// Exact money from JSON number|string (Node money(String(amount))).
pub(crate) fn money(v: &Value) -> Result<Decimal, ApiError> {
    let raw = match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.trim().to_string(),
        _ => return Err(ApiError::bad("Payment amount must be a non-zero number")),
    };
    Decimal::from_str(&raw).map_err(|_| ApiError::bad("Payment amount must be a non-zero number"))
}

/// Node roundMoney: HALF_UP to 2dp, once at persist.
pub(crate) fn round2(v: Decimal) -> Decimal {
    v.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Decimal from DB ::text (exact; bad text reads zero, never float).
pub(crate) fn dec_text(s: Option<String>) -> Decimal {
    s.as_deref()
        .and_then(|t| Decimal::from_str(t).ok())
        .unwrap_or(Decimal::ZERO)
}

/// GET /api/payments query (all text; Node parseInt semantics).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListPaymentsQuery {
    /// Page text.
    pub page: Option<String>,
    /// Per-page text.
    pub per_page: Option<String>,
    /// Gateway code filter.
    pub gateway_code: Option<String>,
    /// Status filter (enum cast in SQL; invalid errors like Node).
    pub status: Option<String>,
    /// Order id filter.
    pub order_id: Option<String>,
    /// Order displayId; unknown = 404, beats orderId.
    pub order_number: Option<String>,
}

/// POST /api/payments/:orderId body = CreatePaymentDto.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePaymentBody {
    /// Gateway code (required string in DTO).
    pub gateway_code: Option<String>,
    /// Amount (number|string, max 2dp in DTO).
    pub amount: Option<Value>,
    /// Transaction id.
    pub transaction_id: Option<String>,
    /// Client retry key (stored namespaced idem: when no txn id).
    pub idempotency_key: Option<String>,
    /// Screenshot reference.
    pub screenshot: Option<String>,
    /// Notes (required for negative correction entries).
    pub notes: Option<String>,
    /// Guest view token.
    pub token: Option<String>,
    /// Eligible CoA asset leaf; absent = gateway mapped account.
    pub account_id: Option<String>,
    /// Legacy account display snapshot.
    pub account: Option<String>,
}

/// PUT /api/payments/:id/verify body = VerifyPaymentDto.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyPaymentBody {
    /// Target status (only PAID/FAILED settable).
    pub status: Option<String>,
    /// Notes (absent keeps existing).
    pub notes: Option<String>,
    /// Gateway fee, >= 0; absent = not recorded.
    pub fee_amount: Option<Value>,
}

/// GET /api/gateways query.
#[derive(Debug, Deserialize)]
pub struct GatewaysQuery {
    /// 'pos' selects POS surface; anything else storefront.
    pub surface: Option<String>,
}

/// GET /api/gateways/admin query.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminGatewaysQuery {
    /// PaymentOptionType filter.
    pub option_type: Option<String>,
}

/// Bank account create/update body (bank-account.dto.ts).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankAccountBody {
    /// Bank name.
    pub bank_name: Option<String>,
    /// Account holder.
    pub account_holder_name: Option<String>,
    /// Account number (identifier string).
    pub account_number: Option<String>,
    /// Branch.
    pub branch_name: Option<String>,
    /// Routing number (identifier string).
    pub routing_number: Option<String>,
    /// SAVINGS | CURRENT only (merchant NPSB rule).
    pub account_type: Option<String>,
    /// Active flag.
    pub is_active: Option<bool>,
    /// Sort order >= 0.
    pub sort_order: Option<i64>,
}

/// POST bkash/piprapay create body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCreateBody {
    /// Order id.
    pub order_id: Option<String>,
    /// Guest view token.
    pub token: Option<String>,
    /// PipraPay email override.
    pub email: Option<String>,
}

/// Parsed payments.* SystemSetting values (payment-settings.ts).
#[derive(Debug, Clone, Copy)]
pub(crate) struct PaymentSettings {
    pub staff_auto_verified: bool,
    pub edit_allowed: bool,
    pub staff_refunds_allowed: bool,
}

/// Node parsePaymentSettings defaults: auto-verified ON, edit OFF,
/// staff refunds ON; only literal 'true' enables.
pub(crate) fn parse_payment_settings(rows: &[(String, String)]) -> PaymentSettings {
    let get = |k: &str| {
        rows.iter()
            .find(|(key, _)| key == k)
            .map(|(_, v)| v.as_str())
    };
    PaymentSettings {
        staff_auto_verified: get("payments.staffAutoVerified").is_none_or(|v| v == "true"),
        edit_allowed: get("payments.editAllowed") == Some("true"),
        staff_refunds_allowed: get("payments.staffRefundsAllowed").is_none_or(|v| v == "true"),
    }
}

/// SystemSetting keys read for effective settings.
pub(crate) const PAYMENT_SETTING_KEYS: [&str; 3] = [
    "payments.staffAutoVerified",
    "payments.editAllowed",
    "payments.staffRefundsAllowed",
];

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn settings_defaults_and_parse() {
        let d = parse_payment_settings(&[]);
        assert!(d.staff_auto_verified && !d.edit_allowed && d.staff_refunds_allowed);
        let rows = vec![
            ("payments.staffAutoVerified".into(), "false".into()),
            ("payments.editAllowed".into(), "true".into()),
        ];
        let p = parse_payment_settings(&rows);
        assert!(!p.staff_auto_verified && p.edit_allowed);
    }

    #[test]
    fn money_exact_and_round_half_up() {
        assert_eq!(money(&json!(0.1)).unwrap().to_string(), "0.1");
        assert_eq!(
            round2(Decimal::from_str("1.005").unwrap()).to_string(),
            "1.01"
        );
        assert_eq!(
            round2(Decimal::from_str("-1.005").unwrap()).to_string(),
            "-1.01"
        );
        assert!(money(&json!("abc")).is_err());
    }
}
