//! Wave 14 payroll money legs (Node payroll-drizzle.repository.ts
//! packet22-C closures: generatePayslipMoney, approvePayslipMoney,
//! setStatusMoney, createPaymentMoney, voidPaymentMoney +
//! markPayslipReviewed). Every leg runs inside the caller's ONE
//! `with_tenant` tx: guard reads, row locks (employee/payslip
//! FOR UPDATE), writes and claim updates commit or roll back
//! together. Money exact Decimal/poisha: DB decimals ::text,
//! HALF_UP 2dp round ONCE at each persist boundary (Node
//! roundMoney/dec), totals exact sums of components, pro-rata
//! ratio exact Decimal division of integer ms spans. Explicit
//! tenant_id = $1::uuid on every query/join/subquery.
//!
//! Exactly-once claims: payslip [employeeId, periodKey] unique
//! (23505 -> Conflict), commission snapshot claim count-asserted
//! under FOR UPDATE, compensation Expense unique
//! (tenant, sourceType, sourceId) ON CONFLICT DO NOTHING,
//! conditional status UPDATEs under the payslip row lock,
//! payment void conditional on voidedAt IS NULL.
//!
//! NOT proven from evidence: PaymentJournalService
//! tryPostPayrollPayment/tryReversePayrollPayment (only the
//! post-commit call sites exist in the Node evidence; accounts,
//! period resolution and idempotency key are absent). A payment
//! that resolves a CoA account (the journal's cash/bank leg) or
//! a void of a payment carrying journalEntryId therefore fails
//! honest 501 named BEFORE any write commits — never a silent
//! journal skip, never money moved without its journal leg.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo_more::db_err;
use super::repo_payroll::{PAYMENT_JSON, PAYSLIP_JSON, get_payslip};
use ecomate_core::error::HttpError;
use ecomate_domain::accounting::round_money;

fn bad(msg: String) -> ApiError {
    ApiError(HttpError::bad_request(msg))
}
fn conflict(msg: &str) -> ApiError {
    ApiError(HttpError::conflict(msg.to_string()))
}
fn not_found(msg: String) -> ApiError {
    ApiError::not_found_msg(msg)
}

/// Node dec(): roundMoney once, exact string bind.
fn dec(v: Decimal) -> String {
    round_money(v).to_string()
}
fn parse_dec(s: &str) -> Decimal {
    s.parse::<Decimal>().unwrap_or(Decimal::ZERO)
}

/// Payslip bundle (payslip + items + employee) inside the open tx.
async fn bundle(conn: &mut PgConnection, tenant_id: Uuid, id: &str) -> Result<Value, ApiError> {
    get_payslip(conn, tenant_id, id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// Salaries expense category id, creating the fallback row
/// race-safely (Node salariesCategoryId verbatim).
async fn salaries_category_id(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<String, ApiError> {
    let found: Option<String> = sqlx::query_scalar(
        "SELECT id FROM expense_categories \
         WHERE tenant_id = $1::uuid AND slug = 'salaries' LIMIT 1",
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(id) = found {
        return Ok(id);
    }
    let created: Option<String> = sqlx::query_scalar(
        "INSERT INTO expense_categories (tenant_id, id, name, slug, \
         description, color, \"expenseKind\", \"isActive\", \"sortOrder\", \
         \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, 'Salaries', \
         'salaries', 'Salaries and payroll compensation', '#3B82F6', \
         'fixed', true, 3, (now() AT TIME ZONE 'UTC'), \
         (now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id, slug) DO NOTHING RETURNING id",
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(id) = created {
        return Ok(id);
    }
    sqlx::query_scalar(
        "SELECT id FROM expense_categories \
         WHERE tenant_id = $1::uuid AND slug = 'salaries' LIMIT 1",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)
}

/// Compensation-expense post, exact (Node postSalaryExpense):
/// salary cost excludes Commission items (they post their own
/// accrual expense). Exactly-once via (tenant, sourceType,
/// sourceId) unique ON CONFLICT DO NOTHING.
async fn post_salary_expense(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payslip_id: &str,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT p.\"periodKey\" AS period_key, \
         p.\"totalEarnings\"::text AS total_earnings, \
         COALESCE((SELECT SUM(i.amount) FROM \"PayslipItem\" i \
          WHERE i.tenant_id = $1::uuid AND i.\"payslipId\" = p.id \
          AND i.type = 'earnings' AND i.label = 'Commission'), 0)::text \
          AS commission \
         FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let amount = round_money(
        parse_dec(&row.get::<String, _>("total_earnings"))
            - parse_dec(&row.get::<String, _>("commission")),
    );
    if amount <= Decimal::ZERO {
        return Ok(());
    }
    let period_key: Option<String> = row.get("period_key");
    let category_id = salaries_category_id(conn, tenant_id).await?;
    let description = format!("Salary — {}", period_key.as_deref().unwrap_or(payslip_id));
    sqlx::query(
        "INSERT INTO \"Expense\" (tenant_id, id, description, \"categoryId\", \
         amount, \"taxAmount\", \"expenseDate\", \"sourceType\", \"sourceId\", \
         \"createdBy\", \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, $3, $4, \
         $5::numeric, 0, (now() AT TIME ZONE 'UTC'), 'payroll', $6, 'system', \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id, \"sourceType\", \"sourceId\") DO NOTHING",
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(&description)
    .bind(&category_id)
    .bind(dec(amount))
    .bind(payslip_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Compensation-expense reversal (Node reverseSalaryExpense):
/// negative mirror of the original payroll expense, exactly-once
/// via (tenant, 'payroll_reversal', payslipId) unique.
async fn reverse_salary_expense(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payslip_id: &str,
) -> Result<(), ApiError> {
    let original: Option<String> = sqlx::query_scalar(
        "SELECT amount::text FROM \"Expense\" \
         WHERE tenant_id = $1::uuid AND \"sourceType\" = 'payroll' \
         AND \"sourceId\" = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(original) = original else {
        return Ok(());
    };
    let period_key: Option<String> = sqlx::query_scalar(
        "SELECT \"periodKey\" FROM \"Payslip\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?
    .flatten();
    let category_id = salaries_category_id(conn, tenant_id).await?;
    let amount = round_money(-parse_dec(&original).abs());
    let description = format!(
        "Salary reversal — {}",
        period_key.as_deref().unwrap_or(payslip_id)
    );
    sqlx::query(
        "INSERT INTO \"Expense\" (tenant_id, id, description, \"categoryId\", \
         amount, \"taxAmount\", \"expenseDate\", \"sourceType\", \"sourceId\", \
         \"createdBy\", \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, $3, $4, \
         $5::numeric, 0, (now() AT TIME ZONE 'UTC'), 'payroll_reversal', $6, \
         'system', (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id, \"sourceType\", \"sourceId\") DO NOTHING",
    )
    .bind(tenant_id)
    .bind(Uuid::new_v4().to_string())
    .bind(&description)
    .bind(&category_id)
    .bind(dec(amount))
    .bind(payslip_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

mod generate;
pub use generate::*;
mod status;
pub use status::*;
mod payments;
pub use payments::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dec_rounds_half_up_once() {
        assert_eq!(dec(parse_dec("100.005")), "100.01");
        assert_eq!(dec(parse_dec("100.004")), "100.00");
        assert_eq!(dec(parse_dec("-0.005")), "-0.01");
    }
}
