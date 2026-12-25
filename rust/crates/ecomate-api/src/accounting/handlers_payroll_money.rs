//! Wave 14 payroll money handlers: generate, approve, status
//! PATCH, payment create/void. Thin: extract -> Node DTO/service
//! gates -> ONE with_tenant write tx -> repo_payroll_money.
//! Guards (admin_payroll feature, manage_payroll permission) are
//! enforced by the guard layer lane; route table records them.

use std::str::FromStr;

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::Value;

use super::dto::{
    ActorContext, ApiError, CreatePaymentBody, GeneratePayslipBody, PayslipStatusBody,
    VoidPaymentBody,
};
use super::handlers::AccountingState;
use super::handlers_more::tenant_uuid;
use super::repo_payroll_money::{self, PaymentInput, PeriodBounds};
use crate::tenant_middleware::TenantContext;

type HandlerResult = Result<Json<Value>, ApiError>;

fn bad(msg: &str) -> ApiError {
    ApiError(HttpError::bad_request(msg.to_string()))
}

/// Dhaka date-only reduction (Node toDhakaDateOnly): the period
/// is compared at day level against structure effectiveFrom.
/// Date-only input stays; offset-bearing instants convert to
/// Asia/Dhaka (UTC+6, no DST); naive datetimes keep their wall
/// date. Returns (timestamp text midnight wall-as-UTC, epoch ms
/// of that UTC midnight, year, month).
fn dhaka_date_only(raw: &str) -> Option<(String, i64, i32, u32)> {
    let date = if raw.len() == 10 {
        parse_date(raw)?
    } else if let Ok(dt) =
        time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339)
    {
        // Dhaka wall date = UTC date of (instant + 6h).
        time::OffsetDateTime::from_unix_timestamp(dt.unix_timestamp() + 6 * 3600)
            .ok()?
            .date()
    } else {
        parse_date(raw.get(..10)?)?
    };
    let (year, month, day) = (date.year(), u32::from(date.month() as u8), date.day());
    let epoch_ms = (i64::from(date.to_julian_day()) - 2_440_588) * 86_400_000;
    Some((
        format!("{year:04}-{month:02}-{day:02}T00:00:00.000"),
        epoch_ms,
        year,
        month,
    ))
}

fn parse_date(raw: &str) -> Option<time::Date> {
    let mut it = raw.split('-');
    let year: i32 = it.next()?.parse().ok()?;
    let month: u8 = it.next()?.parse().ok()?;
    let day: u8 = it.next()?.parse().ok()?;
    if it.next().is_some() {
        return None;
    }
    time::Date::from_calendar_date(year, time::Month::try_from(month).ok()?, day).ok()
}

/// POST /api/payroll/payslips/generate
pub async fn generate_payslip(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<GeneratePayslipBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    if body.employee_id.trim().is_empty() {
        return Err(bad("employeeId should not be empty"));
    }
    let (start_ts, start_ms, year, month) =
        dhaka_date_only(&body.period_start).ok_or_else(|| bad("A payslip period is required"))?;
    let (end_ts, end_ms, _, _) =
        dhaka_date_only(&body.period_end).ok_or_else(|| bad("A payslip period is required"))?;
    let period = PeriodBounds {
        start_ts,
        end_ts,
        start_ms,
        end_ms,
        period_key: format!("{year}-{month:02}"),
    };
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_payroll_money::generate_payslip(conn, tenant_id, &body.employee_id, &period).await
        })
    })
    .await?;
    Ok(Json(row))
}

/// PATCH /api/payroll/payslips/:id/approve (draft -> paid +
/// compensation expense; Node approvePayslip, no actor).
pub async fn approve_payslip(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_payroll_money::approve_payslip(conn, tenant_id, &id).await })
    })
    .await?;
    Ok(Json(row))
}

/// PATCH /api/payroll/payslips/:id/status — reviewed/approved/
/// cancelled with compensation-expense post/reverse legs.
pub async fn set_payslip_status(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Path(id): Path<String>,
    Json(body): Json<PayslipStatusBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let actor_id = actor.and_then(|Extension(a)| a.0);
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_payroll_money::set_payslip_status(
                conn,
                tenant_id,
                &id,
                &body.status,
                actor_id.as_deref(),
            )
            .await
        })
    })
    .await?;
    Ok(Json(row))
}

/// Exact money from JSON number|string (never f64 arithmetic;
/// Node DTO number enters via shortest round-trip repr).
fn parse_amount(v: &Value) -> Result<Decimal, ApiError> {
    let raw = match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return Err(bad("amount must be a finite number")),
    };
    Decimal::from_str(&raw).map_err(|_| bad("amount must be a finite number"))
}

/// Node tryPost/tryReversePayrollPayment: post-commit, outcome
/// logged, never breaks the money movement or the response.
async fn journal_leg(
    state: &AccountingState,
    tenant_id: uuid::Uuid,
    payment_id: &str,
    reverse_reason: Option<&str>,
) {
    let payment_id = payment_id.to_string();
    let reverse_reason = reverse_reason.map(str::to_string);
    let result = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            match &reverse_reason {
                Some(reason) => {
                    super::repo_wave24::reverse_candidate(
                        conn,
                        tenant_id,
                        super::repo_wave24::Kind::Payroll,
                        &payment_id,
                        reason,
                    )
                    .await
                }
                None => {
                    super::repo_wave24::post_candidate(
                        conn,
                        tenant_id,
                        super::repo_wave24::Kind::Payroll,
                        &payment_id,
                        false,
                    )
                    .await
                }
            }
        })
    })
    .await;
    match result {
        Ok(outcome) => {
            tracing::info!(%outcome, "payroll payment journal leg");
        }
        Err(e) => {
            tracing::error!(error = ?e.0, "payroll payment journal leg failed (money already committed)");
        }
    }
}

/// POST /api/payroll/payslips/:id/payments
pub async fn create_payment(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Path(id): Path<String>,
    Json(body): Json<CreatePaymentBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    // CreatePaymentDto: @IsNumber maxDecimalPlaces 2, @Min 0.01.
    let amount = parse_amount(&body.amount)?;
    if amount.scale() > 2 {
        return Err(bad("amount must have at most 2 decimal places"));
    }
    if amount < Decimal::new(1, 2) {
        return Err(bad("amount must not be less than 0.01"));
    }
    let actor_id = actor.and_then(|Extension(a)| a.0);
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let input = PaymentInput {
                amount,
                method: body.method.as_deref(),
                account_id: body.account_id.as_deref(),
                reference_no: body.reference_no.as_deref(),
                note: body.note.as_deref(),
            };
            repo_payroll_money::create_payment(conn, tenant_id, &id, &input, actor_id.as_deref())
                .await
        })
    })
    .await?;
    if let Some(pid) = row.pointer("/payment/id").and_then(Value::as_str) {
        journal_leg(&state, tenant_id, pid, None).await;
    }
    Ok(Json(row))
}

/// POST /api/payroll/payslips/:id/payments/:paymentId/void
pub async fn void_payment(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Path((id, payment_id)): Path<(String, String)>,
    Json(body): Json<VoidPaymentBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    // HrPaymentsService: reason required (trimmed before repo).
    let reason = body.reason.trim().to_string();
    if reason.is_empty() {
        return Err(bad("reason is required to void a payment"));
    }
    let actor_id = actor.and_then(|Extension(a)| a.0);
    let journal_reason = format!("payroll payment voided: {reason}");
    let journal_payment_id = payment_id.clone();
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_payroll_money::void_payment(
                conn,
                tenant_id,
                &id,
                &payment_id,
                &reason,
                actor_id.as_deref(),
            )
            .await
        })
    })
    .await?;
    journal_leg(
        &state,
        tenant_id,
        &journal_payment_id,
        Some(&journal_reason),
    )
    .await;
    Ok(Json(row))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn dhaka_date_only_conversions() {
        // Date-only stays.
        assert_eq!(
            dhaka_date_only("2026-01-01").unwrap().0,
            "2026-01-01T00:00:00.000"
        );
        // Dhaka midnight instant = previous UTC day 18:00Z.
        assert_eq!(
            dhaka_date_only("2025-12-31T18:00:00.000Z").unwrap().0,
            "2026-01-01T00:00:00.000"
        );
        assert_eq!(
            dhaka_date_only("2026-01-01T00:00:00+06:00").unwrap().0,
            "2026-01-01T00:00:00.000"
        );
        // Epoch ms of 2026-01-01 UTC midnight.
        assert_eq!(dhaka_date_only("2026-01-01").unwrap().1, 1_767_225_600_000);
        assert!(dhaka_date_only("2026-13-01").is_none());
        assert!(dhaka_date_only("").is_none());
    }
}
