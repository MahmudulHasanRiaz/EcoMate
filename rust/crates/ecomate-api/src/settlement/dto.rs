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

/// V2 rule create/update body. Every field keeps raw Value so
/// absent (None) vs explicit null (Some(Null)) vs value stays
/// distinguishable (Node UpdateCommissionRuleV2Dto semantics:
/// undefined keeps, null clears nullable fields).
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleV2Body {
    /// Employee id (create only; update DTO has no employeeId).
    pub employee_id: Option<Value>,
    /// Rule name (nullable).
    pub name: Option<Value>,
    /// Purpose (commissionable status).
    pub purpose: Option<Value>,
    /// 'fixed' | 'percent'.
    pub amount_type: Option<Value>,
    /// Amount (number|string, exact, <=2dp per Node DTO).
    pub amount: Option<Value>,
    /// Value basis.
    pub value_basis: Option<Value>,
    /// Min order amount (nullable).
    pub min_order_amount: Option<Value>,
    /// Cap per order (nullable).
    pub cap_per_order: Option<Value>,
    /// Minimum count threshold (nullable).
    pub minimum_count: Option<Value>,
    /// Threshold period (nullable).
    pub threshold_period: Option<Value>,
    /// Effective from ISO/date-only (nullable).
    pub effective_from: Option<Value>,
    /// Effective to ISO/date-only (nullable).
    pub effective_to: Option<Value>,
    /// Active flag.
    pub is_active: Option<Value>,
}

/// Courier invoice list / overview query (Node InvoiceListQueryDto;
/// numbers kept text, parsed leniently like Node Number()).
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InvoiceListQuery {
    /// Page text.
    pub page: Option<String>,
    /// Limit text.
    pub limit: Option<String>,
    /// State filter.
    pub state: Option<String>,
    /// Draft-only flag text ('true').
    pub draft: Option<String>,
    /// Courier filter.
    pub courier: Option<String>,
    /// Credential set id or 'legacy'.
    pub credential_set_id: Option<String>,
    /// Search displayId/invoiceNo.
    pub search: Option<String>,
    /// Invoice-date / overview range from.
    pub from: Option<String>,
    /// Invoice-date / overview range to.
    pub to: Option<String>,
}

/// Courier balances query (Node BalanceQueryDto).
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct BalanceQuery {
    /// Courier filter (dispatch).
    pub courier: Option<String>,
    /// Credential set id or 'legacy'.
    pub credential_set_id: Option<String>,
}

/// Courier exceptions list query.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ExceptionsQuery {
    /// Invoice scope.
    pub invoice_id: Option<String>,
    /// Lifecycle status.
    pub status: Option<String>,
    /// Severity.
    pub severity: Option<String>,
    /// Limit text (controller clamps to 500).
    pub limit: Option<String>,
}

/// Courier invoice detail paging query.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InvoiceDetailQuery {
    /// Rows page text.
    pub rows_page: Option<String>,
    /// Rows limit text.
    pub rows_limit: Option<String>,
    /// Exceptions limit text.
    pub exceptions_limit: Option<String>,
}

/// Courier mappings list query.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct MappingsQuery {
    /// Courier filter.
    pub courier: Option<String>,
}
