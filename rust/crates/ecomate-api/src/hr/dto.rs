//! HR request DTOs (validation shapes; Node DTO parity pending).

use serde::Deserialize;

/// Clock action body (employeeId optional for self-service).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClockDto {
    /// Target employee (admin surface).
    pub employee_id: Option<String>,
    /// Optional note.
    pub note: Option<String>,
    /// Optional date override (YYYY-MM-DD).
    pub date: Option<String>,
}

/// Leave request body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveRequestDto {
    /// Leave type id.
    pub leave_type_id: String,
    /// Start date YYYY-MM-DD.
    pub start_date: String,
    /// End date YYYY-MM-DD.
    pub end_date: String,
    /// Reason.
    pub reason: Option<String>,
}

/// Expense body; amount as string for exact poisha.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseDto {
    /// Category label.
    pub category: String,
    /// Exact decimal amount string.
    pub amount: String,
    /// Note.
    pub note: Option<String>,
}
