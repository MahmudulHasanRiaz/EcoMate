//! Wave 10 payroll reads: payslip list (filters + summary meta +
//! employee display), payslip detail (items + employee), salary
//! structure active/history, employee summary, payslip payments.
//! Node: payroll-drizzle.repository.ts listPayslips/findPayslip/
//! activeStructure/structureHistory/employeeSummary/findPayments.
//! Money ::text exact Decimal; summary numbers are Node's legacy
//! round2 shape computed from exact sums (never f64 sums).

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo_more::db_err;

pub(super) const PAYSLIP_JSON: &str = "jsonb_build_object(\
 'tenantId',p.tenant_id,'id',p.id,'employeeId',p.\"employeeId\",\
 'periodStart',p.\"periodStart\",'periodEnd',p.\"periodEnd\",\
 'totalEarnings',p.\"totalEarnings\"::text,'totalDeductions',p.\"totalDeductions\"::text,\
 'netPay',p.\"netPay\"::text,'status',p.status::text,'generatedAt',p.\"generatedAt\",\
 'paidAt',p.\"paidAt\",'reviewedAt',p.\"reviewedAt\",'approvedAt',p.\"approvedAt\",\
 'reviewedById',p.\"reviewedById\",'approvedById',p.\"approvedById\",\
 'periodKey',p.\"periodKey\",'notes',p.notes,'createdAt',p.\"createdAt\",\
 'updatedAt',p.\"updatedAt\")";

const STRUCTURE_JSON: &str = "jsonb_build_object(\
 'tenantId',s.tenant_id,'id',s.id,'employeeId',s.\"employeeId\",\
 'basicSalary',s.\"basicSalary\"::text,'houseAllowance',s.\"houseAllowance\"::text,\
 'medicalAllowance',s.\"medicalAllowance\"::text,\
 'transportAllowance',s.\"transportAllowance\"::text,\
 'otherAllowance',s.\"otherAllowance\"::text,'taxDeduction',s.\"taxDeduction\"::text,\
 'insuranceDeduction',s.\"insuranceDeduction\"::text,\
 'otherDeduction',s.\"otherDeduction\"::text,'totalEarnings',s.\"totalEarnings\"::text,\
 'totalDeductions',s.\"totalDeductions\"::text,'netSalary',s.\"netSalary\"::text,\
 'effectiveFrom',s.\"effectiveFrom\",'effectiveTo',s.\"effectiveTo\",\
 'isActive',s.\"isActive\",'createdById',s.\"createdById\",'updatedById',s.\"updatedById\",\
 'createdAt',s.\"createdAt\",'updatedAt',s.\"updatedAt\")";

pub(super) const PAYMENT_JSON: &str = "jsonb_build_object(\
 'tenantId',pay.tenant_id,'id',pay.id,'payslipId',pay.\"payslipId\",\
 'amount',pay.amount::text,'paidAt',pay.\"paidAt\",'method',pay.method,\
 'accountId',pay.\"accountId\",'referenceNo',pay.\"referenceNo\",'note',pay.note,\
 'recordedById',pay.\"recordedById\",'voidedAt',pay.\"voidedAt\",\
 'voidedById',pay.\"voidedById\",'voidReason',pay.\"voidReason\",\
 'journalEntryId',pay.\"journalEntryId\",\
 'reversalJournalEntryId',pay.\"reversalJournalEntryId\",'createdAt',pay.\"createdAt\")";

/// Node shapePayslipSummary: exact sums in, round2 numbers out.
pub fn shape_summary(
    employee_count: i64,
    earnings: Option<&str>,
    deductions: Option<&str>,
    net: Option<&str>,
    commission: Option<&str>,
    paid: Option<&str>,
) -> Value {
    let r2 = |v: Option<&str>| -> Decimal {
        v.and_then(|s| s.parse::<Decimal>().ok())
            .unwrap_or(Decimal::ZERO)
            .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
    };
    let net_pay = r2(net);
    let total_paid = r2(paid);
    let num = |d: Decimal| -> Value {
        serde_json::from_str::<Value>(&d.normalize().to_string()).unwrap_or_default()
    };
    json!({
        "employeeCount": employee_count,
        "totalEarnings": num(r2(earnings)),
        "totalDeductions": num(r2(deductions)),
        "totalCommission": num(r2(commission)),
        "netPay": num(net_pay),
        "totalPaid": num(total_paid),
        "outstanding": num((net_pay - total_paid)
            .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)),
    })
}

/// Payslip page + total + summary (full filtered set).
pub async fn list_payslips(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    page: i64,
    per_page: i64,
    period_key: Option<&str>,
    employee_id: Option<&str>,
) -> Result<(Vec<Value>, i64, Value), ApiError> {
    let where_sql = "p.tenant_id = $1::uuid \
        AND ($2::text IS NULL OR p.\"periodKey\" = $2) \
        AND ($3::text IS NULL OR p.\"employeeId\" = $3)";
    let sql = format!(
        "SELECT {PAYSLIP_JSON} || jsonb_build_object('employee', \
         CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(\
         'id',e.id,'employeeId',e.\"employeeId\",'betterAuthUserId',e.\"betterAuthUserId\",\
         'betterAuthUser',jsonb_build_object(\
         'name',COALESCE(NULLIF(TRIM(COALESCE(up.\"firstName\",'') || ' ' || \
         COALESCE(up.\"lastName\",'')),''),''),'email',COALESCE(up.email,''))) END) AS j \
         FROM \"Payslip\" p \
         LEFT JOIN \"Employee\" e ON e.id = p.\"employeeId\" AND e.tenant_id = $1::uuid \
         LEFT JOIN \"UserProfile\" up ON up.\"betterAuthUserId\" = e.\"betterAuthUserId\" \
         AND up.tenant_id = $1::uuid \
         WHERE {where_sql} ORDER BY p.\"createdAt\" DESC, p.id DESC LIMIT $4 OFFSET $5"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(period_key)
        .bind(employee_id)
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let agg_sql = format!(
        "SELECT count(*)::bigint AS total, count(DISTINCT p.\"employeeId\")::bigint AS employees, \
         SUM(p.\"totalEarnings\")::text AS earnings, \
         SUM(p.\"totalDeductions\")::text AS deductions, SUM(p.\"netPay\")::text AS net, \
         (SELECT SUM(i.amount)::text FROM \"PayslipItem\" i \
          JOIN \"Payslip\" p2 ON p2.id = i.\"payslipId\" AND p2.tenant_id = $1::uuid \
          WHERE i.tenant_id = $1::uuid AND i.label = 'Commission' \
          AND p2.tenant_id = $1::uuid \
          AND ($2::text IS NULL OR p2.\"periodKey\" = $2) \
          AND ($3::text IS NULL OR p2.\"employeeId\" = $3)) AS commission, \
         (SELECT SUM(pay.amount)::text FROM \"PayrollPayment\" pay \
          JOIN \"Payslip\" p3 ON p3.id = pay.\"payslipId\" AND p3.tenant_id = $1::uuid \
          WHERE pay.tenant_id = $1::uuid AND pay.\"voidedAt\" IS NULL \
          AND ($2::text IS NULL OR p3.\"periodKey\" = $2) \
          AND ($3::text IS NULL OR p3.\"employeeId\" = $3)) AS paid \
         FROM \"Payslip\" p WHERE {where_sql}"
    );
    let agg = sqlx::query(AssertSqlSafe(agg_sql.as_str()))
        .bind(tenant_id)
        .bind(period_key)
        .bind(employee_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let summary = shape_summary(
        agg.get("employees"),
        agg.get::<Option<String>, _>("earnings").as_deref(),
        agg.get::<Option<String>, _>("deductions").as_deref(),
        agg.get::<Option<String>, _>("net").as_deref(),
        agg.get::<Option<String>, _>("commission").as_deref(),
        agg.get::<Option<String>, _>("paid").as_deref(),
    );
    Ok((
        rows.iter().map(|r| r.get("j")).collect(),
        agg.get("total"),
        summary,
    ))
}

/// Payslip detail with items + employee scalars (row_to_json
/// employee; full EMPLOYEE spec is golden-pass pinned).
pub async fn get_payslip(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {PAYSLIP_JSON} || jsonb_build_object('employee', \
         CASE WHEN e.id IS NULL THEN NULL ELSE row_to_json(e)::jsonb END, \
         'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(\
         'tenantId',i.tenant_id,'id',i.id,'payslipId',i.\"payslipId\",'type',i.type,\
         'label',i.label,'amount',i.amount::text) ORDER BY i.id ASC) \
         FROM \"PayslipItem\" i WHERE i.tenant_id = $1::uuid AND i.\"payslipId\" = p.id),\
         '[]'::jsonb)) AS j \
         FROM \"Payslip\" p \
         LEFT JOIN \"Employee\" e ON e.id = p.\"employeeId\" AND e.tenant_id = $1::uuid \
         WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.get("j")))
}

/// Active salary structure or None.
pub async fn active_structure(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {STRUCTURE_JSON} AS j FROM \"SalaryStructure\" s \
         WHERE s.tenant_id = $1::uuid AND s.\"employeeId\" = $2 \
         AND s.\"isActive\" = true ORDER BY s.id ASC LIMIT 1"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(employee_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.get("j")))
}

async fn structures(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {STRUCTURE_JSON} AS j FROM \"SalaryStructure\" s \
         WHERE s.tenant_id = $1::uuid AND s.\"employeeId\" = $2 \
         ORDER BY s.\"effectiveFrom\" DESC, s.id DESC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(employee_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get("j")).collect())
}

async fn employee_exists(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
) -> Result<Option<Option<String>>, ApiError> {
    // Outer None = no employee; inner = salary text.
    let row = sqlx::query(
        "SELECT e.salary::text AS salary FROM \"Employee\" e \
         WHERE e.tenant_id = $1::uuid AND e.id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.get::<Option<String>, _>("salary")))
}

/// Structure history; None when employee absent (Node 404).
pub async fn structure_history(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
) -> Result<Option<Vec<Value>>, ApiError> {
    if employee_exists(conn, tenant_id, employee_id)
        .await?
        .is_none()
    {
        return Ok(None);
    }
    Ok(Some(structures(conn, tenant_id, employee_id).await?))
}

/// Employee summary bundle shaped as Node getSummary. Note: Node
/// paidAgg/settled payment sums carry no voidedAt filter —
/// preserved verbatim (golden pass to confirm).
pub async fn employee_summary(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    employee_id: &str,
) -> Result<Option<Value>, ApiError> {
    let Some(salary) = employee_exists(conn, tenant_id, employee_id).await? else {
        return Ok(None);
    };
    let structures = structures(conn, tenant_id, employee_id).await?;
    let current = structures
        .iter()
        .find(|s| s.get("isActive").and_then(Value::as_bool) == Some(true))
        .cloned()
        .unwrap_or(Value::Null);
    let recent = sqlx::query(
        "SELECT jsonb_build_object('id',p.id,'periodKey',p.\"periodKey\",\
         'netPay',p.\"netPay\"::text,'status',p.status::text) AS j \
         FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid AND p.\"employeeId\" = $2 \
         ORDER BY p.\"createdAt\" DESC, p.id DESC LIMIT 6",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let settled = sqlx::query(
        "SELECT p.id AS id, p.\"netPay\"::text AS net, \
         COALESCE((SELECT SUM(pay.amount) FROM \"PayrollPayment\" pay \
          WHERE pay.tenant_id = $1::uuid AND pay.\"payslipId\" = p.id),0)::text AS paid \
         FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid AND p.\"employeeId\" = $2 \
         AND p.status::text IN ('approved','partially_paid','paid') ORDER BY p.id ASC",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut outstanding = Decimal::ZERO;
    for r in &settled {
        let net: Decimal = r.get::<String, _>("net").parse().unwrap_or(Decimal::ZERO);
        let paid: Decimal = r.get::<String, _>("paid").parse().unwrap_or(Decimal::ZERO);
        outstanding += net - paid;
    }
    let paid_agg: Option<String> = sqlx::query_scalar(
        "SELECT SUM(pay.amount)::text FROM \"PayrollPayment\" pay \
         JOIN \"Payslip\" p ON p.id = pay.\"payslipId\" AND p.tenant_id = $1::uuid \
         WHERE pay.tenant_id = $1::uuid AND p.\"employeeId\" = $2",
    )
    .bind(tenant_id)
    .bind(employee_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let num = |d: Decimal| -> Value {
        serde_json::from_str::<Value>(
            &d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
                .normalize()
                .to_string(),
        )
        .unwrap_or_default()
    };
    Ok(Some(json!({
        "currentStructure": current,
        "mirrorSalary": salary.as_deref()
            .and_then(|s| s.parse::<Decimal>().ok()).map(num),
        "structures": structures,
        "payslips": recent.iter().map(|r| r.get::<Value, _>("j")).collect::<Vec<_>>(),
        "totalPaid": num(paid_agg.as_deref()
            .and_then(|s| s.parse::<Decimal>().ok()).unwrap_or(Decimal::ZERO)),
        "outstanding": num(outstanding),
    })))
}

/// Payslip payments; None when payslip absent (Node 404).
pub async fn payslip_payments(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    payslip_id: &str,
) -> Result<Option<Vec<Value>>, ApiError> {
    let exists: Option<i64> = sqlx::query_scalar(
        "SELECT 1::bigint FROM \"Payslip\" p WHERE p.tenant_id = $1::uuid AND p.id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(payslip_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if exists.is_none() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {PAYMENT_JSON} AS j FROM \"PayrollPayment\" pay \
         WHERE pay.tenant_id = $1::uuid AND pay.\"payslipId\" = $2 \
         ORDER BY pay.\"paidAt\" DESC, pay.id DESC"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(payslip_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(Some(rows.iter().map(|r| r.get("j")).collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_exact_outstanding() {
        let s = shape_summary(
            2,
            Some("100.10"),
            Some("0.20"),
            Some("99.90"),
            None,
            Some("40.00"),
        );
        assert_eq!(s["employeeCount"], 2);
        assert_eq!(s["outstanding"].to_string(), "59.9");
        assert_eq!(s["totalCommission"].to_string(), "0");
    }
}
