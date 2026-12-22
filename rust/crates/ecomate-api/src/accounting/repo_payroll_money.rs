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

/// Period bounds reduced to Dhaka date-only by the handler
/// (Node toDhakaDateOnly + computePeriodKey).
pub struct PeriodBounds {
    /// periodStart wall-as-UTC timestamp text (midnight).
    pub start_ts: String,
    /// periodEnd wall-as-UTC timestamp text (midnight).
    pub end_ts: String,
    /// periodStart epoch ms (UTC midnight of the Dhaka date).
    pub start_ms: i64,
    /// periodEnd epoch ms.
    pub end_ms: i64,
    /// YYYY-MM period identity.
    pub period_key: String,
}

struct Item {
    kind: &'static str,
    label: String,
    amount: Decimal,
}

/// generatePayslipMoney: guard + snapshot reads + payslip/items +
/// commission claims in ONE tx under the employee row lock.
pub async fn generate_payslip(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
    period: &PeriodBounds,
) -> Result<Value, ApiError> {
    let emp = sqlx::query(
        "SELECT extract(epoch FROM (e.\"joiningDate\" AT TIME ZONE 'UTC'))::text \
         AS joining_epoch FROM \"Employee\" e \
         WHERE e.tenant_id = $1::uuid AND e.id = $2 LIMIT 1 FOR UPDATE OF e",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(emp) = emp else {
        return Err(not_found(format!(
            "Employee with ID {employee_id} not found"
        )));
    };
    let joining_ms = parse_dec(&emp.get::<String, _>("joining_epoch")) * Decimal::from(1000);

    let structure = sqlx::query(
        "SELECT s.\"basicSalary\"::text AS basic, \
         s.\"houseAllowance\"::text AS house, \
         s.\"medicalAllowance\"::text AS medical, \
         s.\"transportAllowance\"::text AS transport, \
         s.\"otherAllowance\"::text AS other, \
         s.\"taxDeduction\"::text AS tax, \
         s.\"insuranceDeduction\"::text AS insurance, \
         s.\"otherDeduction\"::text AS other_ded \
         FROM \"SalaryStructure\" s \
         WHERE s.tenant_id = $1::uuid AND s.\"employeeId\" = $2 \
         AND s.\"isActive\" = true AND s.\"effectiveFrom\" <= $3::timestamp \
         AND (s.\"effectiveTo\" IS NULL OR s.\"effectiveTo\" >= $4::timestamp) \
         ORDER BY s.id ASC LIMIT 1",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.end_ts)
    .bind(&period.start_ts)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(structure) = structure else {
        return Err(bad("No active salary structure for this period".to_string()));
    };

    let existing: Option<String> = sqlx::query_scalar(
        "SELECT p.id FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid \
         AND p.\"employeeId\" = $2 AND p.\"periodKey\" = $3 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.period_key)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if existing.is_some() {
        return Err(conflict("Payslip already exists for this period"));
    }

    // Pro-rata ratio: exact division of integer ms spans,
    // clamped 0..1, same tenure semantics as Node.
    let span_ms = period.end_ms - period.start_ms;
    let mut ratio = Decimal::ONE;
    if span_ms > 0 {
        let effective_start = joining_ms.max(Decimal::from(period.start_ms));
        ratio = (Decimal::from(period.end_ms) - effective_start) / Decimal::from(span_ms);
        if ratio < Decimal::ZERO {
            ratio = Decimal::ZERO;
        }
        if ratio > Decimal::ONE {
            ratio = Decimal::ONE;
        }
    }

    let ledger = |table: &'static str| {
        format!(
            "SELECT l.type::text AS type, l.amount::text AS amount, l.reason \
             FROM \"{table}\" l WHERE l.tenant_id = $1::uuid \
             AND l.\"employeeId\" = $2 AND l.status::text = 'approved' \
             AND (l.\"applicableFrom\" IS NULL \
                  OR l.\"applicableFrom\" <= $3::timestamp) \
             AND (l.\"applicableTo\" IS NULL \
                  OR l.\"applicableTo\" >= $4::timestamp) ORDER BY l.id ASC"
        )
    };
    let mut ledger_items: Vec<Item> = Vec::new();
    let mut ledger_earnings_total = Decimal::ZERO;
    let mut ledger_deductions_total = Decimal::ZERO;
    for (table, kind) in [
        ("EmployeeEarning", "earnings"),
        ("EmployeeDeduction", "deductions"),
    ] {
        let sql = ledger(table);
        let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(employee_id)
            .bind(&period.end_ts)
            .bind(&period.start_ts)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        for r in &rows {
            let reason: String = r.get("reason");
            let label = if reason.is_empty() {
                r.get::<String, _>("type")
            } else {
                reason
            };
            let amount = parse_dec(&r.get::<String, _>("amount"));
            if kind == "earnings" {
                ledger_earnings_total += amount;
            } else {
                ledger_deductions_total += amount;
            }
            ledger_items.push(Item {
                kind,
                label,
                amount,
            });
        }
    }
    // Node item order: prorated, structure deductions, ledger
    // earnings, ledger deductions, commission v1, v2. Split the
    // combined ledger vec back into its two halves by kind.
    let (ledger_earning_items, ledger_deduction_items): (Vec<Item>, Vec<Item>) =
        ledger_items.into_iter().partition(|i| i.kind == "earnings");

    let commission_v1 = sqlx::query(
        "SELECT c.id, c.amount::text AS amount FROM \"CommissionEarning\" c \
         WHERE c.tenant_id = $1::uuid AND c.\"employeeId\" = $2 \
         AND c.status::text = 'approved' AND c.\"payslipId\" IS NULL \
         AND c.\"createdAt\" >= $3::timestamp \
         AND c.\"createdAt\" <= $4::timestamp \
         AND NOT EXISTS (SELECT 1 FROM \"CommissionReversal\" r \
          WHERE r.tenant_id = $1::uuid AND r.\"commissionEarningId\" = c.id) \
         ORDER BY c.id ASC FOR UPDATE OF c",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.start_ts)
    .bind(&period.end_ts)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let commission_v2 = sqlx::query(
        "SELECT c.id, c.amount::text AS amount, \
         COALESCE((SELECT SUM(r.amount) FROM \"CommissionReversalV2\" r \
          WHERE r.tenant_id = $1::uuid AND r.\"ledgerId\" = c.id), 0)::text \
          AS reversed \
         FROM \"CommissionLedgerV2\" c \
         WHERE c.tenant_id = $1::uuid AND c.\"employeeId\" = $2 \
         AND c.status::text = 'approved' AND c.\"payslipId\" IS NULL \
         AND c.\"qualifiedAt\" >= $3::timestamp \
         AND c.\"qualifiedAt\" <= $4::timestamp \
         ORDER BY c.id ASC FOR UPDATE OF c",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .bind(&period.start_ts)
    .bind(&period.end_ts)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let prorated: Vec<Item> = [
        ("Basic Salary", "basic"),
        ("House Allowance", "house"),
        ("Medical Allowance", "medical"),
        ("Transport Allowance", "transport"),
        ("Other Allowance", "other"),
    ]
    .iter()
    .map(|(label, col)| Item {
        kind: "earnings",
        label: (*label).to_string(),
        // Rounding-once: each prorated item is a persist boundary.
        amount: round_money(parse_dec(&structure.get::<String, _>(*col)) * ratio),
    })
    .collect();
    let structure_deductions: Vec<Item> = [
        ("Tax", "tax"),
        ("Insurance", "insurance"),
        ("Other Deduction", "other_ded"),
    ]
    .iter()
    .map(|(label, col)| Item {
        kind: "deductions",
        label: (*label).to_string(),
        amount: parse_dec(&structure.get::<String, _>(*col)),
    })
    .collect();
    let commission_items: Vec<Item> = commission_v1
        .iter()
        .map(|c| Item {
            kind: "earnings",
            label: "Commission".to_string(),
            amount: parse_dec(&c.get::<String, _>("amount")),
        })
        .collect();
    let v2_items: Vec<Item> = commission_v2
        .iter()
        .map(|r| {
            round_money(
                parse_dec(&r.get::<String, _>("amount"))
                    - parse_dec(&r.get::<String, _>("reversed")),
            )
        })
        .filter(|net| *net > Decimal::ZERO)
        .map(|net| Item {
            kind: "earnings",
            label: "Commission".to_string(),
            amount: net,
        })
        .collect();

    let sum = |items: &[Item]| items.iter().map(|i| i.amount).sum::<Decimal>();
    let gross_earnings =
        sum(&prorated) + ledger_earnings_total + sum(&commission_items) + sum(&v2_items);
    let total_deductions = sum(&structure_deductions) + ledger_deductions_total;
    let net_pay = round_money(gross_earnings - total_deductions);

    let payslip_id = Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO \"Payslip\" (tenant_id, id, \"employeeId\", \
         \"periodStart\", \"periodEnd\", \"periodKey\", \"totalEarnings\", \
         \"totalDeductions\", \"netPay\", status, \"generatedAt\", \
         \"createdAt\", \"updatedAt\") VALUES ($1::uuid, $2, $3, \
         $4::timestamp, $5::timestamp, $6, $7::numeric, $8::numeric, \
         $9::numeric, 'draft', (now() AT TIME ZONE 'UTC'), \
         (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(&payslip_id)
    .bind(employee_id)
    .bind(&period.start_ts)
    .bind(&period.end_ts)
    .bind(&period.period_key)
    .bind(dec(gross_earnings))
    .bind(dec(total_deductions))
    .bind(dec(net_pay))
    .fetch_one(&mut *conn)
    .await;
    if let Err(e) = inserted {
        // Exactly-once rests on [employeeId, periodKey] unique.
        if e.as_database_error()
            .and_then(|d| d.code())
            .is_some_and(|c| c == "23505")
        {
            return Err(conflict("Payslip already exists for this period"));
        }
        return Err(db_err(e));
    }

    let items: Vec<Item> = prorated
        .into_iter()
        .chain(structure_deductions)
        .chain(ledger_earning_items)
        .chain(ledger_deduction_items)
        .chain(commission_items)
        .chain(v2_items)
        .collect();
    for item in &items {
        sqlx::query(
            "INSERT INTO \"PayslipItem\" (tenant_id, id, \"payslipId\", \
             type, label, amount) VALUES ($1::uuid, $2, $3, $4, $5, $6::numeric)",
        )
        .bind(tenant_id)
        .bind(Uuid::new_v4().to_string())
        .bind(&payslip_id)
        .bind(item.kind)
        .bind(&item.label)
        .bind(dec(item.amount))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }

    // Snapshot claim, count-asserted: every earning that fed this
    // payslip must be claimed by it, or the tx rolls back. Node
    // claims ALL locked v2 rows, incl. fully-reversed (net<=0).
    for (table, ids) in [
        (
            "CommissionLedgerV2",
            commission_v2
                .iter()
                .map(|r| r.get::<String, _>("id"))
                .collect::<Vec<_>>(),
        ),
        (
            "CommissionEarning",
            commission_v1
                .iter()
                .map(|r| r.get::<String, _>("id"))
                .collect::<Vec<_>>(),
        ),
    ] {
        if ids.is_empty() {
            continue;
        }
        let sql = format!(
            "UPDATE \"{table}\" SET \"payslipId\" = $3 \
             WHERE tenant_id = $1::uuid AND id = ANY($2::text[]) \
             AND \"payslipId\" IS NULL RETURNING id"
        );
        let claimed = sqlx::query(AssertSqlSafe(sql.as_str()))
            .bind(tenant_id)
            .bind(&ids)
            .bind(&payslip_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        if claimed.len() != ids.len() {
            return Err(conflict("Payslip already exists for this period"));
        }
    }

    bundle(conn, tenant_id, &payslip_id).await
}

/// Lock payslip row, return status text (404 Node exact).
async fn lock_payslip_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<String, ApiError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status::text FROM \"Payslip\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    status.ok_or_else(|| not_found(format!("Payslip with ID {id} not found")))
}

/// approvePayslipMoney: draft -> paid + compensation expense,
/// one tx. Conditional UPDATE is the claim (row lock held).
pub async fn approve_payslip(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    let status = lock_payslip_status(conn, tenant_id, id).await?;
    if status != "draft" {
        return Err(bad(format!(
            "Cannot approve payslip with status \"{status}\""
        )));
    }
    let updated = sqlx::query(
        "UPDATE \"Payslip\" SET status = 'paid', \
         \"paidAt\" = (now() AT TIME ZONE 'UTC'), \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 AND status = 'draft' \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if updated.is_none() {
        let again = lock_payslip_status(conn, tenant_id, id).await?;
        return Err(bad(format!(
            "Cannot approve payslip with status \"{again}\""
        )));
    }
    post_salary_expense(conn, tenant_id, id).await?;
    bundle(conn, tenant_id, id).await
}

/// setStatus: reviewed (markPayslipReviewed) / approved /
/// cancelled (setStatusMoney + expense post/reverse). Unknown
/// target: Node falls through to 404-then-Invalid-transition-to.
pub async fn set_payslip_status(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
    target: &str,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let status = lock_payslip_status(conn, tenant_id, id).await?;
    let allowed: &[&str] = match target {
        "reviewed" => &["draft"],
        "approved" => &["reviewed"],
        "cancelled" => &["draft", "reviewed"],
        _ => return Err(bad(format!("Invalid transition to \"{target}\""))),
    };
    if !allowed.contains(&status.as_str()) {
        return Err(bad(format!(
            "Invalid transition from \"{status}\" to \"{target}\""
        )));
    }
    // Conditional claim: status must still be an allowed source.
    let updated = match target {
        "reviewed" => sqlx::query(
            "UPDATE \"Payslip\" SET status = 'reviewed', \
             \"reviewedAt\" = (now() AT TIME ZONE 'UTC'), \
             \"reviewedById\" = $3, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 AND status = 'draft' \
             RETURNING id",
        )
        .bind(tenant_id)
        .bind(id)
        .bind(actor_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
        "approved" => sqlx::query(
            "UPDATE \"Payslip\" SET status = 'approved', \
             \"approvedAt\" = (now() AT TIME ZONE 'UTC'), \
             \"approvedById\" = $3, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 AND status = 'reviewed' \
             RETURNING id",
        )
        .bind(tenant_id)
        .bind(id)
        .bind(actor_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
        _ => sqlx::query(
            "UPDATE \"Payslip\" SET status = 'cancelled', \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 \
             AND status IN ('draft', 'reviewed') RETURNING id",
        )
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
    };
    if updated.is_none() {
        let again = lock_payslip_status(conn, tenant_id, id).await?;
        return Err(bad(format!(
            "Invalid transition from \"{again}\" to \"{target}\""
        )));
    }
    match target {
        "approved" => post_salary_expense(conn, tenant_id, id).await?,
        "cancelled" => reverse_salary_expense(conn, tenant_id, id).await?,
        _ => {}
    }
    bundle(conn, tenant_id, id).await
}

/// Payment create input (amount already exact-rounded by handler).
pub struct PaymentInput<'a> {
    /// Exact amount, HALF_UP 2dp once.
    pub amount: Decimal,
    /// Gateway code (method).
    pub method: Option<&'a str>,
    /// Explicit CoA account id.
    pub account_id: Option<&'a str>,
    /// Reference number.
    pub reference_no: Option<&'a str>,
    /// Note.
    pub note: Option<&'a str>,
}

async fn payment_and_payslip(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payment_id: &str,
    payslip_id: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT {PAYMENT_JSON} AS j FROM \"PayrollPayment\" pay \
         WHERE pay.tenant_id = $1::uuid AND pay.id = $2 LIMIT 1"
    );
    let payment: Value = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(payment_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let sql = format!(
        "SELECT {PAYSLIP_JSON} AS j FROM \"Payslip\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1"
    );
    let payslip: Value = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(json!({ "payment": payment, "payslip": payslip }))
}

/// createPaymentMoney: guard, live-sum, gateway/account
/// resolution and status flip in one tx under the payslip lock.
/// Journal leg: honest 501 before commit when an account
/// resolves (see module doc) — no partial money movement.
pub async fn create_payment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payslip_id: &str,
    input: &PaymentInput<'_>,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let slip = sqlx::query(
        "SELECT p.status::text AS status, p.\"netPay\"::text AS net_pay \
         FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid AND p.id = $2 \
         LIMIT 1 FOR UPDATE OF p",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(slip) = slip else {
        return Err(not_found(format!("Payslip with ID {payslip_id} not found")));
    };
    let status: String = slip.get("status");
    if ["draft", "reviewed", "cancelled"].contains(&status.as_str()) {
        return Err(bad("Payslip must be approved before payment".to_string()));
    }
    let amount = round_money(input.amount);
    let paid_so_far: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0)::text FROM \"PayrollPayment\" \
         WHERE tenant_id = $1::uuid AND \"payslipId\" = $2 \
         AND \"voidedAt\" IS NULL",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let paid_so_far = parse_dec(&paid_so_far);
    let net_pay = parse_dec(&slip.get::<String, _>("net_pay"));
    if paid_so_far + amount > net_pay {
        return Err(bad("Payment exceeds net pay".to_string()));
    }

    let mut gateway_account_id: Option<String> = None;
    if let Some(method) = input.method {
        if method.trim().is_empty() {
            return Err(bad("Payment gateway is required".to_string()));
        }
        let gw: Option<Option<String>> = sqlx::query_scalar(
            "SELECT \"accountId\" FROM \"PaymentGateway\" \
             WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(method)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some(account_id) = gw else {
            return Err(bad(format!(
                "Unknown payment gateway \"{method}\". Configure it in Settings → Payment Gateways."
            )));
        };
        gateway_account_id = account_id;
    }
    let mut account_id: Option<String> = gateway_account_id;
    if let Some(explicit) = input.account_id {
        let acct = sqlx::query(
            "SELECT name, type::text AS type, \"isGroup\", \"isActive\" \
             FROM \"Account\" WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(explicit)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some(acct) = acct else {
            return Err(not_found(format!("Account {explicit} not found")));
        };
        if acct.get::<String, _>("type") != "asset"
            || acct.get::<bool, _>("isGroup")
            || !acct.get::<bool, _>("isActive")
        {
            return Err(bad(format!(
                "Account \"{}\" is not an active, non-group Asset account (Cash/Bank)",
                acct.get::<String, _>("name")
            )));
        }
        account_id = Some(explicit.to_string());
    }

    if account_id.is_some() {
        // Journal leg unproven (PaymentJournalService absent
        // from evidence): refuse whole tx, never fake/skip.
        return Err(ApiError::not_ported(
            "payroll payment journal leg (PaymentJournalService.tryPostPayrollPayment)",
        ));
    }

    let payment_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO \"PayrollPayment\" (tenant_id, id, \"payslipId\", \
         amount, \"paidAt\", method, \"accountId\", \"referenceNo\", note, \
         \"recordedById\", \"createdAt\") VALUES ($1::uuid, $2, $3, \
         $4::numeric, (now() AT TIME ZONE 'UTC'), $5, $6, $7, $8, $9, \
         (now() AT TIME ZONE 'UTC'))",
    )
    .bind(tenant_id)
    .bind(&payment_id)
    .bind(payslip_id)
    .bind(dec(amount))
    .bind(input.method)
    .bind(account_id.as_deref())
    .bind(input.reference_no)
    .bind(input.note)
    .bind(actor_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;

    let paid = paid_so_far + amount >= net_pay;
    let updated = if paid {
        sqlx::query(
            "UPDATE \"Payslip\" SET status = 'paid', \
             \"paidAt\" = (now() AT TIME ZONE 'UTC'), \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 \
             AND status IN ('approved', 'partially_paid', 'paid') RETURNING id",
        )
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?
    } else {
        sqlx::query(
            "UPDATE \"Payslip\" SET status = 'partially_paid', \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2 \
             AND status IN ('approved', 'partially_paid', 'paid') RETURNING id",
        )
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?
    };
    if updated.is_none() {
        return Err(ApiError(HttpError::internal()));
    }
    payment_and_payslip(conn, tenant_id, &payment_id, payslip_id).await
}

/// voidPaymentMoney: void + status recompute, payslip-locked,
/// conditional on voidedAt IS NULL. Journal reversal leg:
/// honest 501 before commit when journalEntryId is present.
pub async fn void_payment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payslip_id: &str,
    payment_id: &str,
    reason: &str,
    actor_id: Option<&str>,
) -> Result<Value, ApiError> {
    let slip = sqlx::query(
        "SELECT p.\"netPay\"::text AS net_pay FROM \"Payslip\" p \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 \
         LIMIT 1 FOR UPDATE OF p",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(slip) = slip else {
        return Err(not_found(format!("Payslip with ID {payslip_id} not found")));
    };
    let pay = sqlx::query(
        "SELECT pay.\"payslipId\" AS payslip_id, \
         pay.\"voidedAt\" IS NOT NULL AS voided, pay.\"journalEntryId\" \
         AS journal_entry_id \
         FROM \"PayrollPayment\" pay \
         WHERE pay.tenant_id = $1::uuid AND pay.id = $2 \
         LIMIT 1 FOR UPDATE OF pay",
    )
    .bind(tenant_id)
    .bind(payment_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(pay) = pay else {
        return Err(not_found(format!("Payment with ID {payment_id} not found")));
    };
    if pay.get::<String, _>("payslip_id") != payslip_id {
        return Err(not_found(format!("Payment with ID {payment_id} not found")));
    }
    if pay.get::<bool, _>("voided") {
        return Err(bad("Payment is already voided".to_string()));
    }
    if pay.get::<Option<String>, _>("journal_entry_id").is_some() {
        return Err(ApiError::not_ported(
            "payroll payment journal reversal leg (PaymentJournalService.tryReversePayrollPayment)",
        ));
    }

    let voided = sqlx::query(
        "UPDATE \"PayrollPayment\" SET \
         \"voidedAt\" = (now() AT TIME ZONE 'UTC'), \
         \"voidedById\" = $3, \"voidReason\" = $4 \
         WHERE tenant_id = $1::uuid AND id = $2 AND \"voidedAt\" IS NULL \
         RETURNING id",
    )
    .bind(tenant_id)
    .bind(payment_id)
    .bind(actor_id)
    .bind(reason)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if voided.is_none() {
        return Err(bad("Payment is already voided".to_string()));
    }

    let total_valid: String = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0)::text FROM \"PayrollPayment\" \
         WHERE tenant_id = $1::uuid AND \"payslipId\" = $2 \
         AND \"voidedAt\" IS NULL",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let total_valid = parse_dec(&total_valid);
    let net_pay = parse_dec(&slip.get::<String, _>("net_pay"));
    let status = if total_valid >= net_pay {
        "paid"
    } else if total_valid > Decimal::ZERO {
        "partially_paid"
    } else {
        "approved"
    };
    // Node: paidAt = now when paid, else NULL.
    let paid_at_sql = if status == "paid" {
        "(now() AT TIME ZONE 'UTC')"
    } else {
        "NULL"
    };
    // status is one of three fixed literals (enum column: a
    // text bind would not coerce, a literal does).
    let sql = format!(
        "UPDATE \"Payslip\" SET status = '{status}', \
         \"paidAt\" = {paid_at_sql}, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2 RETURNING id"
    );
    sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    payment_and_payslip(conn, tenant_id, payment_id, payslip_id).await
}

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
