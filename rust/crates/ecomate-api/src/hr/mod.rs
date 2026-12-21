//! HR routes (74): hr-attendance 13, hr-leave 11, hr-shifts
//! 11, hr-self-service 22, employees 11, expenses 6.
//! Coverage: rust/HR-POS-COVERAGE.md. Guards (feature
//! admin_hr, roles/permissions) enforced by guard lane.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers::{clock, create_expense, create_leave, not_yet};

/// Node-identical route table (HR family, 74 routes).
/// Clock/leave/expense creates validate; other legs honest 501.
pub fn routes() -> Router {
    Router::new()
        .route("/api/employees", get(not_yet).post(not_yet))
        .route(
            "/api/employees/{id}",
            delete(not_yet).get(not_yet).put(not_yet),
        )
        .route(
            "/api/employees/{id}/bank-accounts",
            get(not_yet).post(not_yet),
        )
        .route(
            "/api/employees/bank-accounts/{accountId}",
            delete(not_yet).patch(not_yet),
        )
        .route(
            "/api/employees/bank-accounts/{accountId}/primary",
            post(not_yet),
        )
        .route("/api/employees/search/ba-users", get(not_yet))
        .route("/api/expenses", get(not_yet).post(create_expense))
        .route(
            "/api/expenses/{id}",
            delete(not_yet).get(not_yet).put(not_yet),
        )
        .route("/api/expenses/summary", get(not_yet))
        .route("/api/hr/attendance", get(not_yet))
        .route("/api/hr/attendance/adjustments", get(not_yet).post(not_yet))
        .route("/api/hr/attendance/break/end", post(not_yet))
        .route("/api/hr/attendance/break/start", post(not_yet))
        .route("/api/hr/attendance/check-in", post(clock))
        .route("/api/hr/attendance/check-out", post(not_yet))
        .route("/api/hr/attendance/close-session", post(not_yet))
        .route("/api/hr/attendance/daily-overview", get(not_yet))
        .route("/api/hr/attendance/days", post(not_yet))
        .route("/api/hr/attendance/history", get(not_yet))
        .route("/api/hr/attendance/report", get(not_yet))
        .route("/api/hr/attendance/today", get(not_yet))
        .route("/api/hr/leave-balances", get(not_yet))
        .route("/api/hr/leave-calendar", get(not_yet))
        .route("/api/hr/leave-requests", get(not_yet).post(create_leave))
        .route("/api/hr/leave-requests/{id}/approve", patch(not_yet))
        .route("/api/hr/leave-requests/{id}/cancel", patch(not_yet))
        .route("/api/hr/leave-requests/{id}/reject", patch(not_yet))
        .route("/api/hr/leave-types", get(not_yet).post(not_yet))
        .route("/api/hr/leave-types/{id}", delete(not_yet).patch(not_yet))
        .route("/api/hr/my/attendance", get(not_yet))
        .route("/api/hr/my/attendance/break/end", post(not_yet))
        .route("/api/hr/my/attendance/break/start", post(not_yet))
        .route("/api/hr/my/attendance/check-in", post(not_yet))
        .route("/api/hr/my/attendance/check-out", post(not_yet))
        .route("/api/hr/my/attendance/report", get(not_yet))
        .route("/api/hr/my/attendance/today", get(not_yet))
        .route("/api/hr/my/commissions", get(not_yet))
        .route("/api/hr/my/deductions", get(not_yet))
        .route("/api/hr/my/earnings", get(not_yet))
        .route("/api/hr/my/leave-balances", get(not_yet))
        .route("/api/hr/my/leave-requests", get(not_yet).post(not_yet))
        .route("/api/hr/my/leave-requests/{id}/cancel", patch(not_yet))
        .route("/api/hr/my/leave-types", get(not_yet))
        .route("/api/hr/my/payslips", get(not_yet))
        .route("/api/hr/my/payslips/{id}", get(not_yet))
        .route("/api/hr/my/payslips/{id}/payments", get(not_yet))
        .route("/api/hr/my/performance", get(not_yet))
        .route("/api/hr/my/profile", get(not_yet))
        .route("/api/hr/my/salary", get(not_yet))
        .route("/api/hr/my/schedule", get(not_yet))
        .route("/api/hr/shifts", get(not_yet).post(not_yet))
        .route("/api/hr/shifts/custom-preset", post(not_yet))
        .route("/api/hr/shifts/employees/{id}/bulk-rotation", post(not_yet))
        .route("/api/hr/shifts/employees/{id}/quick-assign", post(not_yet))
        .route(
            "/api/hr/shifts/employees/{id}/rotation",
            delete(not_yet).get(not_yet).post(not_yet),
        )
        .route(
            "/api/hr/shifts/presets/{id}",
            delete(not_yet).get(not_yet).put(not_yet),
        )
}
