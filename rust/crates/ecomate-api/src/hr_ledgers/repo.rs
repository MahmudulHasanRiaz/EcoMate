//! Ledger SQL (Node payroll/payroll-drizzle.repository.ts
//! ledgerList/createLedgerMoney/approveLedgerMoney, the
//! 'payroll.reads'/'payroll.ledger' closures HrLedgersService
//! delegates to). Money ::text (Prisma Decimal JSON string),
//! dates ISO-ms-Z, tenant_id $n::uuid on every statement.
use super::dto::{ApiError, CreateLedgerBody};
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "hr-ledgers query failed");
    ApiError(HttpError::internal())
}

fn table(kind: &str) -> &'static str {
    if kind == "earning" {
        "EmployeeEarning"
    } else {
        "EmployeeDeduction"
    }
}

/// ledgerSpec() jsonb: alias `l`.
pub(super) const LEDGER_JSON: &str = r#"jsonb_build_object(
 'tenantId',l.tenant_id,'id',l.id,'employeeId',l."employeeId",
 'type',l.type::text,'amount',l.amount::text,'reason',l.reason,
 'applicableFrom',CASE WHEN l."applicableFrom" IS NULL THEN NULL
   ELSE to_char(l."applicableFrom",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'applicableTo',CASE WHEN l."applicableTo" IS NULL THEN NULL
   ELSE to_char(l."applicableTo",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'status',l.status::text,'payslipId',l."payslipId",
 'createdById',l."createdById",'approvedById',l."approvedById",
 'approvedAt',CASE WHEN l."approvedAt" IS NULL THEN NULL
   ELSE to_char(l."approvedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'createdAt',to_char(l."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(l."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// RETURNING form: same spec on the inserted/updated row alias.
fn returning_json() -> String {
    LEDGER_JSON.replace("l.", "x.")
}

pub(super) async fn list(
    conn: &mut PgConnection,
    t: Uuid,
    kind: &str,
    page: i64,
    per_page: i64,
    employee_id: Option<&str>,
    status: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    // Node: only truthy filters apply; createdAt DESC, id DESC.
    let sql = format!(
        r#"SELECT {LEDGER_JSON} AS j, count(*) OVER() AS total
           FROM "{}" l
           WHERE l.tenant_id=$1::uuid
             AND ($2::text IS NULL OR l."employeeId"=$2)
             AND ($3::text IS NULL OR l.status::text=$3)
           ORDER BY l."createdAt" DESC, l.id DESC
           LIMIT $4 OFFSET $5"#,
        table(kind)
    );
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(employee_id.filter(|s| !s.is_empty()))
        .bind(status.filter(|s| !s.is_empty()))
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    // Empty page: Node still returns the true total (separate
    // count query); fetch it when the window count is absent.
    let total = match rows.first() {
        Some(r) => r.1,
        None => {
            let csql = format!(
                r#"SELECT count(*)::bigint FROM "{}" l
                   WHERE l.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR l."employeeId"=$2)
                     AND ($3::text IS NULL OR l.status::text=$3)"#,
                table(kind)
            );
            let c: (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(csql.as_str()))
                .bind(t)
                .bind(employee_id.filter(|s| !s.is_empty()))
                .bind(status.filter(|s| !s.is_empty()))
                .fetch_one(&mut *conn)
                .await
                .map_err(db_err)?;
            c.0
        }
    };
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

pub(super) async fn create(
    conn: &mut PgConnection,
    t: Uuid,
    kind: &str,
    body: &CreateLedgerBody,
    amount_text: &str,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let emp: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Employee" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
            .bind(t)
            .bind(&body.employee_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if emp.is_none() {
        return Err(ApiError::not_found("Employee not found"));
    }
    let sql = format!(
        r#"INSERT INTO "{}" AS x
           (tenant_id,id,"employeeId",type,amount,reason,
            "applicableFrom","applicableTo",status,"createdById",
            "createdAt","updatedAt")
           VALUES ($1::uuid,$2,$3,$4::text,$5::numeric,$6,
             CASE WHEN $7::text IS NULL THEN NULL
                  ELSE ($7::timestamptz AT TIME ZONE 'UTC') END,
             CASE WHEN $8::text IS NULL THEN NULL
                  ELSE ($8::timestamptz AT TIME ZONE 'UTC') END,
             'draft',$9,
             (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
           RETURNING {} AS j"#,
        table(kind),
        returning_json()
    );
    let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&body.employee_id)
        .bind(&body.ledger_type)
        .bind(amount_text)
        .bind(&body.reason)
        .bind(&body.applicable_from)
        .bind(&body.applicable_to)
        .bind(actor)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.0)
}

pub(super) async fn approve(
    conn: &mut PgConnection,
    t: Uuid,
    kind: &str,
    id: &str,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let label = if kind == "earning" {
        "Earning"
    } else {
        "Deduction"
    };
    let gsql = format!(
        r#"SELECT status::text FROM "{}"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1 FOR UPDATE"#,
        table(kind)
    );
    let row: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(gsql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some((status,)) = row else {
        return Err(ApiError::not_found(format!("{label} not found")));
    };
    if status != "draft" {
        return Err(ApiError::bad(format!(
            "Cannot approve {kind} with status \"{status}\""
        )));
    }
    let sql = format!(
        r#"UPDATE "{}" AS x SET status='approved',"approvedById"=$3,
             "approvedAt"=(now() AT TIME ZONE 'UTC'),
             "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE x.tenant_id=$1::uuid AND x.id=$2 AND x.status='draft'
           RETURNING {} AS j"#,
        table(kind),
        returning_json()
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(actor)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::bad(format!("Cannot approve {kind} with status \"{status}\"")))
}
