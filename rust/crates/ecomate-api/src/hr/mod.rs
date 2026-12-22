//! HR routes (74): hr-attendance 13, hr-leave 11, hr-shifts
//! 11, hr-self-service 22, employees 11, expenses 6.
//! Coverage: rust/HR-POS-COVERAGE.md. Guards (feature
//! admin_hr, roles/permissions) enforced by guard lane.
mod central;
mod dto;
mod employee_common;
mod handlers;
mod handlers_attendance;
mod handlers_employee_create;
mod handlers_employee_delete;
mod handlers_employee_update;
mod handlers_leave;
mod handlers_self;
mod repo;

use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers as h;
pub use handlers::HrState;
use handlers_attendance as at;
use handlers_leave as lv;
use handlers_self as sf;

/// Node-identical route table (HR family, 74 routes).
pub fn routes(state: HrState) -> Router {
    Router::new()
        .route(
            "/api/employees",
            get(h::employees_list).post(handlers_employee_create::employee_create),
        )
        .route(
            "/api/employees/{id}",
            delete(handlers_employee_delete::employee_delete)
                .get(h::employee_get)
                .put(handlers_employee_update::employee_update),
        )
        .route(
            "/api/employees/{id}/bank-accounts",
            get(h::bank_list).post(h::bank_create),
        )
        .route(
            "/api/employees/bank-accounts/{accountId}",
            delete(h::bank_delete).patch(h::bank_update),
        )
        .route(
            "/api/employees/bank-accounts/{accountId}/primary",
            post(h::bank_primary),
        )
        .route(
            "/api/employees/search/ba-users",
            get(handlers_employee_delete::search_ba_users),
        )
        .route(
            "/api/expenses",
            get(h::expenses_list).post(h::expense_create),
        )
        .route(
            "/api/expenses/{id}",
            delete(h::expense_delete)
                .get(h::expense_get)
                .put(h::expense_update),
        )
        .route("/api/expenses/summary", get(h::expenses_summary))
        .route("/api/hr/attendance", get(at::attendance_list))
        .route(
            "/api/hr/attendance/adjustments",
            get(at::adjustments_list).post(at::adjustment_create),
        )
        .route("/api/hr/attendance/break/end", post(at::break_end))
        .route("/api/hr/attendance/break/start", post(at::break_start))
        .route("/api/hr/attendance/check-in", post(at::check_in))
        .route("/api/hr/attendance/check-out", post(at::check_out))
        .route("/api/hr/attendance/close-session", post(at::close_session))
        .route("/api/hr/attendance/daily-overview", get(at::daily_overview))
        .route("/api/hr/attendance/days", post(at::day_create))
        .route("/api/hr/attendance/history", get(at::history))
        .route("/api/hr/attendance/report", get(at::report))
        .route("/api/hr/attendance/today", get(at::today))
        .route("/api/hr/leave-balances", get(lv::leave_balances))
        .route("/api/hr/leave-calendar", get(lv::leave_calendar))
        .route(
            "/api/hr/leave-requests",
            get(lv::leave_requests_list).post(lv::leave_request_create),
        )
        .route(
            "/api/hr/leave-requests/{id}/approve",
            patch(lv::leave_approve),
        )
        .route(
            "/api/hr/leave-requests/{id}/cancel",
            patch(lv::leave_cancel),
        )
        .route(
            "/api/hr/leave-requests/{id}/reject",
            patch(lv::leave_reject),
        )
        .route(
            "/api/hr/leave-types",
            get(lv::leave_types_list).post(lv::leave_type_create),
        )
        .route(
            "/api/hr/leave-types/{id}",
            delete(lv::leave_type_delete).patch(lv::leave_type_update),
        )
        .route("/api/hr/my/attendance", get(sf::my_attendance))
        .route("/api/hr/my/attendance/break/end", post(sf::my_break_end))
        .route(
            "/api/hr/my/attendance/break/start",
            post(sf::my_break_start),
        )
        .route("/api/hr/my/attendance/check-in", post(sf::my_check_in))
        .route("/api/hr/my/attendance/check-out", post(sf::my_check_out))
        .route("/api/hr/my/attendance/report", get(sf::my_report))
        .route("/api/hr/my/attendance/today", get(sf::my_today))
        .route("/api/hr/my/commissions", get(sf::commissions))
        .route("/api/hr/my/deductions", get(sf::deductions))
        .route("/api/hr/my/earnings", get(sf::earnings))
        .route("/api/hr/my/leave-balances", get(sf::my_leave_balances))
        .route(
            "/api/hr/my/leave-requests",
            get(sf::my_leave_requests).post(sf::my_leave_create),
        )
        .route(
            "/api/hr/my/leave-requests/{id}/cancel",
            patch(sf::my_leave_cancel),
        )
        .route("/api/hr/my/leave-types", get(sf::my_leave_types))
        .route("/api/hr/my/payslips", get(sf::payslips))
        .route("/api/hr/my/payslips/{id}", get(sf::payslip_get))
        .route(
            "/api/hr/my/payslips/{id}/payments",
            get(sf::payslip_payments),
        )
        .route("/api/hr/my/performance", get(sf::performance))
        .route("/api/hr/my/profile", get(sf::profile))
        .route("/api/hr/my/salary", get(sf::salary))
        .route("/api/hr/my/schedule", get(sf::schedule))
        .route(
            "/api/hr/shifts",
            get(lv::shifts_list).post(lv::shift_create),
        )
        .route(
            "/api/hr/shifts/custom-preset",
            post(lv::shift_custom_preset),
        )
        .route(
            "/api/hr/shifts/employees/{id}/bulk-rotation",
            post(lv::rotation_bulk),
        )
        .route(
            "/api/hr/shifts/employees/{id}/quick-assign",
            post(lv::rotation_quick),
        )
        .route(
            "/api/hr/shifts/employees/{id}/rotation",
            delete(lv::rotation_clear)
                .get(lv::rotation_get)
                .post(lv::rotation_set),
        )
        .route(
            "/api/hr/shifts/presets/{id}",
            delete(lv::shift_delete)
                .get(lv::shift_get)
                .put(lv::shift_update),
        )
        .with_state(state)
}
