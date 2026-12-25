//! Accounting/payroll request shapes + API error mapping.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use ecomate_domain::accounting::AccountingError;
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
impl From<HttpError> for ApiError {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}
impl From<AccountingError> for ApiError {
    fn from(e: AccountingError) -> Self {
        Self(HttpError::bad_request(e.to_string()))
    }
}
impl ApiError {
    /// 404 Node message.
    pub fn not_found_msg(msg: String) -> Self {
        Self(HttpError::not_found(msg))
    }
    /// Honest 501 for not-yet-ported legs (never fake success).
    #[allow(dead_code)]
    pub fn not_ported(what: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("{what} not yet ported to Rust (Batch 4 remainder)"),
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

/// Actor marker: session guard lane inserts; absent = unknown actor.
#[derive(Debug, Clone)]
pub struct ActorContext(pub Option<String>);

/// GET entries query.
#[derive(Debug, Deserialize)]
pub struct EntriesQuery {
    /// Page (1-based).
    pub page: Option<i64>,
    /// Per page.
    #[serde(rename = "perPage")]
    pub per_page: Option<i64>,
    /// Financial period filter.
    #[serde(rename = "periodId")]
    pub period_id: Option<String>,
}

/// Report query.
#[derive(Debug, Deserialize)]
pub struct ReportQuery {
    /// Financial period id.
    #[serde(rename = "periodId")]
    pub period_id: Option<String>,
}

/// POST /api/accounting/entries body (Node CreateJournalEntryDto;
/// money accepted as JSON number or string, parsed exact — never
/// through f64 arithmetic).
#[derive(Debug, Deserialize)]
pub struct CreateEntryBody {
    /// Financial period id.
    #[serde(rename = "periodId")]
    pub period_id: String,
    /// Entry date ISO string.
    #[serde(rename = "entryDate")]
    pub entry_date: String,
    /// Description.
    pub description: String,
    /// Optional reference number.
    #[serde(rename = "referenceNo")]
    pub reference_no: Option<String>,
    /// Journal lines.
    pub lines: Vec<EntryLineBody>,
}

/// One journal line in the create body.
#[derive(Debug, Deserialize)]
pub struct EntryLineBody {
    /// Account id.
    #[serde(rename = "accountId")]
    pub account_id: String,
    /// Debit (number or string).
    pub debit: Value,
    /// Credit (number or string).
    pub credit: Value,
    /// Optional description.
    pub description: Option<String>,
}

/// Payslips list query.
#[derive(Debug, Deserialize)]
pub struct PayslipsQuery {
    /// Page.
    pub page: Option<i64>,
    /// Per page.
    #[serde(rename = "perPage")]
    pub per_page: Option<i64>,
    /// Period key YYYY-MM.
    #[serde(rename = "periodKey")]
    pub period_key: Option<String>,
    /// Employee filter.
    #[serde(rename = "employeeId")]
    pub employee_id: Option<String>,
}

/// PATCH payslip status body.
#[derive(Debug, Deserialize)]
pub struct PayslipStatusBody {
    /// Target status text.
    pub status: String,
}

/// Page query (accounts/periods list envelope).
#[derive(Debug, Deserialize)]
pub struct PageQuery {
    /// Page.
    pub page: Option<i64>,
    /// Per page.
    #[serde(rename = "perPage")]
    pub per_page: Option<i64>,
}

/// GET /api/accounts query.
#[derive(Debug, Deserialize)]
pub struct AccountsQuery {
    /// Account type filter.
    #[serde(rename = "type")]
    pub account_type: Option<String>,
    /// Page.
    pub page: Option<i64>,
    /// Per page.
    #[serde(rename = "perPage")]
    pub per_page: Option<i64>,
}

/// POST/PUT /api/accounts body (Create/UpdateAccountDto).
/// parentId/description keep raw Value so absent vs explicit
/// null stays distinguishable (Node undefined-strip semantics).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountBody {
    /// Account code.
    pub code: Option<String>,
    /// Account name.
    pub name: Option<String>,
    /// Account type enum text.
    #[serde(rename = "type")]
    pub account_type: Option<String>,
    /// Parent account id (absent/null/string).
    pub parent_id: Option<Value>,
    /// Description (absent/null/string).
    pub description: Option<Value>,
    /// Active flag.
    pub is_active: Option<bool>,
    /// Group flag.
    pub is_group: Option<bool>,
}

/// POST /api/financial-periods body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodBody {
    /// Period name.
    pub name: String,
    /// Start date ISO.
    pub start_date: String,
    /// End date ISO.
    pub end_date: String,
}

/// POST /api/opening-balances body (money number|string exact).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpeningBalanceBody {
    /// Account id.
    pub account_id: String,
    /// Period id.
    pub period_id: String,
    /// Debit.
    pub debit: Value,
    /// Credit.
    pub credit: Value,
}

/// POST /api/payroll/payslips/generate body (GeneratePayslipDto).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratePayslipBody {
    /// Employee id.
    pub employee_id: String,
    /// Period start ISO date/datetime.
    pub period_start: String,
    /// Period end ISO date/datetime.
    pub period_end: String,
}

/// POST /api/payroll/payslips/:id/payments body (CreatePaymentDto;
/// payslipId travels in the path, never the body). Amount is a
/// JSON number in Node (@IsNumber maxDecimalPlaces 2, @Min 0.01);
/// accepted number|string here, parsed exact, same gates.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePaymentBody {
    /// Payment amount (number or string, exact).
    pub amount: Value,
    /// Payment gateway code (method).
    pub method: Option<String>,
    /// Explicit CoA asset leaf account id.
    pub account_id: Option<String>,
    /// Reference number.
    pub reference_no: Option<String>,
    /// Note.
    pub note: Option<String>,
}

/// POST /api/payroll/payslips/:id/payments/:paymentId/void body.
#[derive(Debug, Deserialize)]
pub struct VoidPaymentBody {
    /// Void reason (required, non-empty after trim).
    pub reason: String,
}
