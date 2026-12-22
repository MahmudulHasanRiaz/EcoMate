//! Settlement request shapes + API error (Node DTOs, main 69d487c).
//! Money accepted as JSON number|string, parsed exact — never f64.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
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
    /// Honest 501.
    pub fn not_ported(what: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("{what} not yet ported to Rust (settlement remainder)"),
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

/// Actor marker (guard lane inserts).
#[derive(Debug, Clone)]
pub struct ActorContext(pub Option<String>);

/// Rules list query.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesQuery {
    /// Employee filter.
    pub employee_id: Option<String>,
    /// 'true'|'false' text (Node query semantics).
    pub is_active: Option<String>,
}

/// Earnings list query.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarningsQuery {
    /// Employee filter.
    pub employee_id: Option<String>,
    /// Reversed filter text.
    pub reversed: Option<String>,
    /// In-payroll filter text.
    pub in_payroll: Option<String>,
    /// Page.
    pub page: Option<i64>,
    /// Per page.
    pub per_page: Option<i64>,
}

/// Legacy rule create/update body. Nullable fields keep raw Value
/// so absent vs explicit null stays distinguishable.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRuleBody {
    /// Employee id.
    pub employee_id: Option<String>,
    /// Trigger status id (absent/null/string).
    pub trigger_status_id: Option<Value>,
    /// Amount type enum text.
    pub amount_type: Option<String>,
    /// Amount (number|string).
    pub amount: Option<Value>,
    /// Value basis (absent/null/string).
    pub value_basis: Option<Value>,
    /// Min order amount (absent/null/number).
    pub min_order_amount: Option<Value>,
    /// Cap per order (absent/null/number).
    pub cap_per_order: Option<Value>,
    /// Active flag.
    pub is_active: Option<bool>,
}

/// Set-active body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetActiveBody {
    /// Active flag.
    pub is_active: bool,
}

/// POST v2 rules/preview body = CreateCommissionRuleV2Dto.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct PreviewRuleDto {
    /// Employee id.
    pub employee_id: String,
    /// Rule name.
    pub name: Option<String>,
    /// Purpose (commissionable status).
    pub purpose: String,
    /// 'fixed' | 'percent'.
    pub amount_type: String,
    /// Amount (number|string).
    pub amount: Value,
    /// Value basis.
    pub value_basis: Option<String>,
    /// Min order amount.
    pub min_order_amount: Option<Value>,
    /// Cap per order.
    pub cap_per_order: Option<Value>,
    /// Minimum count threshold.
    pub minimum_count: Option<i64>,
    /// Threshold period.
    pub threshold_period: Option<String>,
    /// Effective from ISO.
    pub effective_from: Option<String>,
    /// Effective to ISO.
    pub effective_to: Option<String>,
    /// Active flag.
    pub is_active: Option<bool>,
}
