//! HR request DTOs + error (Node dto/*.ts shapes).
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
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn not_yet(leg: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("not yet ported: {leg} (HR-POS-COVERAGE.md)"),
        ))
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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmployeeListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub status: Option<String>,
    pub department_id: Option<String>,
    pub designation_id: Option<String>,
    pub reporting_to_id: Option<String>,
    pub attendance_method: Option<String>,
    pub search: Option<String>,
    pub sort_by: Option<String>,
    pub sort_order: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BankAccountDto {
    pub bank_name: Option<String>,
    pub branch_name: Option<String>,
    pub account_name: Option<String>,
    pub account_number: Option<String>,
    pub account_type: Option<String>,
    pub routing_number: Option<String>,
    pub is_primary: Option<bool>,
    pub verification_status: Option<String>,
    pub verification_note: Option<String>,
    pub notes: Option<String>,
}

/// Expense body; amount number or string, exact decimal text.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseDto {
    pub description: Option<String>,
    pub category_id: Option<String>,
    pub amount: Option<Value>,
    pub tax_amount: Option<Value>,
    pub expense_date: Option<String>,
    pub payment_method: Option<String>,
    pub payment_account_id: Option<String>,
    pub reference_no: Option<String>,
    pub notes: Option<String>,
    pub receipt_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub category_id: Option<String>,
    pub from_date: Option<String>,
    pub to_date: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClockDto {
    pub employee_id: Option<String>,
    pub note: Option<String>,
    pub date: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttendanceListQuery {
    pub date: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub employee_id: Option<String>,
    pub status: Option<String>,
    pub department_id: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustDto {
    pub employee_id: Option<String>,
    pub field: Option<String>,
    pub original_value: Option<String>,
    pub corrected_value: Option<String>,
    pub reason: Option<String>,
    pub day_id: Option<String>,
    pub session_id: Option<String>,
    pub break_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDayDto {
    pub employee_id: Option<String>,
    pub date: Option<String>,
    pub status: Option<String>,
    pub reason: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseSessionDto {
    pub day_id: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveTypeDto {
    pub name: Option<String>,
    pub code: Option<String>,
    pub days_per_year: Option<i64>,
    pub is_paid: Option<bool>,
    pub is_active: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveRequestDto {
    pub employee_id: Option<String>,
    pub type_id: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub days: Option<i64>,
    pub reason: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecideDto {
    pub decision_note: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftPresetDto {
    pub name: Option<String>,
    pub code: Option<String>,
    pub start_time: Option<String>,
    pub end_time: Option<String>,
    pub grace_minutes: Option<i64>,
    pub break_minutes: Option<i64>,
    pub notes: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationDto {
    pub day_of_week: Option<i64>,
    pub shift_preset_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkRotationDto {
    pub rotations: Option<Vec<RotationDto>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAssignDto {
    pub shift_preset_id: Option<String>,
    pub days: Option<Vec<i64>>,
}
