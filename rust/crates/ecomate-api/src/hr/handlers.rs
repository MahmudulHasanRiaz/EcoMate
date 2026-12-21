//! Thin handlers. Pure validation real; DB legs honest 501
//! until SQL parity lands (HR-POS-COVERAGE.md).

use axum::{Json, http::StatusCode};
use ecomate_domain::hr::{ranges_overlap, validate_expense_amount};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::str::FromStr;

use super::dto::{ClockDto, ExpenseDto, LeaveRequestDto};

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

/// Clock endpoints: date shape validated, day-tx leg 501.
pub(crate) async fn clock(
    Json(dto): Json<ClockDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if let Some(date) = &dto.date
        && (date.len() != 10 || !date.chars().nth(4).is_some_and(|c| c == '-'))
    {
        return Err(bad_request("date must be YYYY-MM-DD".into()));
    }
    let _ = (&dto.employee_id, &dto.note);
    Ok(not_yet().await)
}

/// Leave create: range validated, balance/overlap DB legs 501.
pub(crate) async fn create_leave(
    Json(dto): Json<LeaveRequestDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    if dto.end_date < dto.start_date {
        return Err(bad_request("endDate must be on or after startDate".into()));
    }
    let _ = ranges_overlap(
        &dto.start_date,
        &dto.end_date,
        &dto.start_date,
        &dto.end_date,
    );
    let _ = (&dto.leave_type_id, &dto.reason);
    Ok(not_yet().await)
}

/// Expense create: exact amount validated, insert leg 501.
pub(crate) async fn create_expense(
    Json(dto): Json<ExpenseDto>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    let amount = Decimal::from_str(&dto.amount)
        .map_err(|_| bad_request("amount must be a valid decimal".into()))?;
    validate_expense_amount(amount).map_err(|e| bad_request(e.to_string()))?;
    let _ = (&dto.category, &dto.note);
    Ok(not_yet().await)
}
