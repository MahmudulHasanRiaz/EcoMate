//! Wave 24 accounting handlers: POST payments/backfill-journals
//! (Node PaymentJournalService.backfillRecordedPayments) and
//! POST payroll/salary-structure (SetSalaryStructureDto).
//! Money exact Decimal from JSON number text / string, never f64.

use std::str::FromStr;

use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::dto::{ActorContext, ApiError};
use super::handlers::AccountingState;
use super::handlers_more::tenant_uuid;
use super::repo_wave24::{self, Candidate};
use super::repo_wave24_salary::{SalaryInput, set_salary_structure};
use crate::tenant_middleware::TenantContext;

type HandlerResult = Result<Json<Value>, ApiError>;

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
fn validation(errors: Vec<String>) -> ApiError {
    ApiError(HttpError::validation(errors))
}

/// Exact money from a JSON number/string; None when absent.
fn money_opt(v: &Value) -> Option<Result<Decimal, ApiError>> {
    match v {
        Value::Null => None,
        Value::Number(n) => Some(
            Decimal::from_str(&n.to_string())
                .map(|mut d| {
                    d.rescale(2);
                    d
                })
                .map_err(|_| bad("Invalid money amount")),
        ),
        Value::String(s) => Some(
            Decimal::from_str(s.trim())
                .map(|mut d| {
                    d.rescale(2);
                    d
                })
                .map_err(|_| bad("Invalid money amount")),
        ),
        _ => Some(Err(bad("Invalid money amount"))),
    }
}

/// POST /api/accounting/payments/backfill-journals
/// Body BackfillJournalsDto {dryRun?, limit? 1..=2000}; per-kind
/// cap default 500. Each candidate posts in its OWN tx (Node
/// poster-per-payment; a failure is a `failed` item, never a
/// whole-run abort — guard() parity).
pub async fn backfill_journals(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let mut errors = Vec::new();
    let dry_run = match &body["dryRun"] {
        Value::Null => false,
        Value::Bool(b) => *b,
        _ => {
            errors.push("dryRun must be a boolean value".to_string());
            false
        }
    };
    let limit = match &body["limit"] {
        Value::Null => 500i64,
        Value::Number(n) => match n.as_i64() {
            Some(v) if (1..=2000).contains(&v) => v,
            _ => {
                errors.push("limit must not be less than 1".to_string());
                errors.push("limit must not be greater than 2000".to_string());
                500
            }
        },
        _ => {
            errors.push("limit must be an integer number".to_string());
            500
        }
    };
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    let tenant_id = tenant_uuid(&ctx)?;
    let read_opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let candidates: Vec<Candidate> = with_tenant(&state.db, tenant_id, read_opts, |conn| {
        Box::pin(async move { repo_wave24::backfill_scan(conn, tenant_id, limit).await })
    })
    .await?;
    let mut items = Vec::new();
    for c in &candidates {
        let (kind, id) = (c.kind, c.id.clone());
        // Dry-run: read-only tx, guards only, no lock/write.
        let opts = if dry_run {
            TxOptions {
                access_mode: AccessMode::ReadOnly,
                ..TxOptions::default()
            }
        } else {
            TxOptions::default()
        };
        let result = with_tenant(&state.db, tenant_id, opts, |conn| {
            Box::pin(async move {
                repo_wave24::post_candidate(conn, tenant_id, kind, &id, dry_run).await
            })
        })
        .await;
        let outcome = match result {
            Ok(v) => v,
            Err(e) => json!({
                "status": "failed",
                "journalEntryId": Value::Null,
                "reason": e.0.message.as_str().unwrap_or("failed"),
            }),
        };
        // Amount exact string (Node Number(amount) — money exact
        // wins, same divergence as collect verify legs).
        items.push(json!({
            "kind": c.kind.name(),
            "paymentId": c.id,
            "amount": c.amount,
            "outcome": outcome,
        }));
    }
    let count = |s: &str| items.iter().filter(|i| i["outcome"]["status"] == s).count();
    Ok(Json(json!({
        "dryRun": dry_run,
        "scanned": items.len(),
        "posted": count("posted"),
        "adopted": count("adopted"),
        "wouldPost": count("would_post"),
        "skipped": count("skipped"),
        "failed": count("failed"),
        "items": items,
    })))
}

/// POST /api/payroll/salary-structure (SetSalaryStructureDto:
/// employeeId + effectiveFrom required, basicSalary >= 0,
/// allowances/deductions optional >= 0).
pub async fn set_salary_structure_handler(
    State(state): State<AccountingState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Option<Extension<ActorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let mut errors = Vec::new();
    let employee_id = body["employeeId"].as_str().unwrap_or_default().to_string();
    if employee_id.trim().is_empty() {
        errors.push("employeeId should not be empty".to_string());
    }
    let effective_from = body["effectiveFrom"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    if effective_from.trim().is_empty() {
        errors.push("effectiveFrom should not be empty".to_string());
    }
    let fields = [
        "basicSalary",
        "houseAllowance",
        "medicalAllowance",
        "transportAllowance",
        "otherAllowance",
        "taxDeduction",
        "insuranceDeduction",
        "otherDeduction",
    ];
    let mut amounts = [Decimal::ZERO; 8];
    for (i, f) in fields.iter().enumerate() {
        match money_opt(&body[f]) {
            None => {
                if i == 0 {
                    errors.push(format!(
                        "{f} must be a number conforming to the specified constraints"
                    ));
                }
            }
            Some(Ok(d)) => {
                if d < Decimal::ZERO {
                    errors.push(format!("{f} must not be less than 0"));
                }
                amounts[i] = d;
            }
            Some(Err(_)) => {
                errors.push(format!(
                    "{f} must be a number conforming to the specified constraints"
                ));
            }
        }
    }
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    let tenant_id = tenant_uuid(&ctx)?;
    let actor_id = actor.and_then(|Extension(a)| a.0);
    let input = SalaryInput {
        employee_id,
        effective_from,
        amounts,
    };
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(
            async move { set_salary_structure(conn, tenant_id, &input, actor_id.as_deref()).await },
        )
    })
    .await?;
    Ok(Json(row))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn money_exact_from_number_text() {
        let v: Value = serde_json::from_str("{\"a\": 0.10, \"b\": \"123.45\"}").unwrap();
        assert_eq!(money_opt(&v["a"]).unwrap().unwrap().to_string(), "0.10");
        assert_eq!(money_opt(&v["b"]).unwrap().unwrap().to_string(), "123.45");
        assert!(money_opt(&Value::Null).is_none());
    }
}
