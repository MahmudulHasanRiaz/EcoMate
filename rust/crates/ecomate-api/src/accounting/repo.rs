//! Accounting/payroll SQL only: parameterized, explicit tenant_id
//! predicates + RLS GUC from `with_tenant`. Tables/columns from
//! Node drizzle repos (main `69d487c`): "Account",
//! "FinancialPeriod", "JournalEntry", "JournalEntryLine",
//! "OrderCounter" (JE family). Payslip reads use row_to_json
//! (full column set unverified — see ACCOUNTING-COVERAGE.md).

use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use ecomate_core::error::HttpError;
use ecomate_domain::accounting::{AccountType, BalancedJournal, ReportRow};

fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "accounting query failed");
    ApiError(HttpError::internal())
}

/// Journal entries page + total (Node listEntries shape).
pub async fn list_entries(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    page: i64,
    per_page: i64,
    period_id: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    let total: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM \"JournalEntry\" WHERE tenant_id = $1 \
         AND ($2::text IS NULL OR \"periodId\"::text = $2)",
    )
    .bind(tenant_id)
    .bind(period_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let rows = sqlx::query(
        "SELECT row_to_json(e) AS j FROM \"JournalEntry\" e \
         WHERE e.tenant_id = $1 AND ($2::text IS NULL OR e.\"periodId\"::text = $2) \
         ORDER BY e.\"entryDate\" DESC, e.\"createdAt\" DESC LIMIT $3 OFFSET $4",
    )
    .bind(tenant_id)
    .bind(period_id)
    .bind(per_page)
    .bind((page - 1) * per_page)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let data = rows.iter().map(|r| r.get::<Value, _>("j")).collect();
    Ok((data, total))
}

/// Single entry with lines+account, or None.
pub async fn get_entry(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let row = sqlx::query(
        "SELECT row_to_json(e) || jsonb_build_object('lines', COALESCE((\
           SELECT jsonb_agg(row_to_json(l) || jsonb_build_object('account', row_to_json(a)) \
             ORDER BY l.\"createdAt\") \
           FROM \"JournalEntryLine\" l LEFT JOIN \"Account\" a \
             ON a.id = l.\"accountId\" AND a.tenant_id = l.tenant_id \
           WHERE l.\"entryId\" = e.id AND l.tenant_id = e.tenant_id), '[]'::jsonb)) AS j \
         FROM \"JournalEntry\" e WHERE e.tenant_id = $1 AND e.id::text = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.get::<Value, _>("j")))
}

/// Period row (id, name, isClosed, start/end dates) or None.
#[allow(dead_code)]
pub struct PeriodRow {
    /// Period name.
    pub name: String,
    /// Closed flag.
    pub is_closed: bool,
    /// Start date (y,m,d) UTC.
    pub start: (i32, u32, u32),
    /// End date (y,m,d) UTC.
    pub end: (i32, u32, u32),
}

/// Fetch period by id.
pub async fn get_period(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    period_id: &str,
) -> Result<Option<PeriodRow>, ApiError> {
    let row = sqlx::query(
        "SELECT name, \"isClosed\", \
         extract(year FROM \"startDate\")::int AS sy, extract(month FROM \"startDate\")::int AS sm, \
         extract(day FROM \"startDate\")::int AS sd, \
         extract(year FROM \"endDate\")::int AS ey, extract(month FROM \"endDate\")::int AS em, \
         extract(day FROM \"endDate\")::int AS ed \
         FROM \"FinancialPeriod\" WHERE tenant_id = $1 AND id::text = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(period_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| PeriodRow {
        name: r.get("name"),
        is_closed: r.get("is_closed"),
        start: (
            r.get("sy"),
            r.get::<i32, _>("sm") as u32,
            r.get::<i32, _>("sd") as u32,
        ),
        end: (
            r.get("ey"),
            r.get::<i32, _>("em") as u32,
            r.get::<i32, _>("ed") as u32,
        ),
    }))
}

/// Account (name, code, isGroup) by id.
pub async fn get_account_flags(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    account_id: &str,
) -> Result<Option<(String, String, bool)>, ApiError> {
    let row = sqlx::query(
        "SELECT name, code, \"isGroup\" FROM \"Account\" \
         WHERE tenant_id = $1 AND id::text = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(account_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| (r.get("name"), r.get("code"), r.get("isGroup"))))
}

/// Insert balanced journal + lines; mint JE-YYMMDD-NNNN via
/// OrderCounter family 'JE' (Node createEntryTx, Dhaka date parts
/// passed in). Returns entry JSON.
#[allow(clippy::too_many_arguments)]
pub async fn insert_entry(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    period_id: &str,
    entry_date_iso: &str,
    dhaka_ymd: (i32, u32, u32),
    description: &str,
    reference_no: Option<&str>,
    created_by: Option<&str>,
    journal: &BalancedJournal,
    is_opening: bool,
) -> Result<Value, ApiError> {
    let date_str = format!(
        "{:02}{:02}{:02}",
        dhaka_ymd.0.rem_euclid(100),
        dhaka_ymd.1,
        dhaka_ymd.2
    );
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO \"OrderCounter\" (tenant_id, date, family, seq) \
         VALUES ($1, $2, 'JE', 1) \
         ON CONFLICT (tenant_id, date, family) \
         DO UPDATE SET seq = \"OrderCounter\".seq + 1 RETURNING seq",
    )
    .bind(tenant_id)
    .bind(&date_str)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let entry_no = format!("JE-{date_str}-{seq:04}");
    let entry_id: Uuid = sqlx::query_scalar(
        "INSERT INTO \"JournalEntry\" (tenant_id, id, \"entryNo\", \"periodId\", \
         \"entryDate\", description, \"totalDebit\", \"totalCredit\", \"isOpening\", \
         \"referenceNo\", \"createdBy\", \"createdAt\", \"updatedAt\") VALUES \
         ($1, gen_random_uuid(), $2, $3::uuid, ($4::timestamptz AT TIME ZONE 'UTC'), \
         $5, $6::numeric, $7::numeric, $8, $9, $10, now(), now()) RETURNING id",
    )
    .bind(tenant_id)
    .bind(&entry_no)
    .bind(period_id)
    .bind(entry_date_iso)
    .bind(description)
    .bind(journal.total_debit.to_string())
    .bind(journal.total_credit.to_string())
    .bind(is_opening)
    .bind(reference_no)
    .bind(created_by)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    for line in &journal.lines {
        sqlx::query(
            "INSERT INTO \"JournalEntryLine\" (tenant_id, id, \"entryId\", \
             \"accountId\", debit, credit, description, \"createdAt\", \"updatedAt\") \
             VALUES ($1, gen_random_uuid(), $2, $3::uuid, $4::numeric, $5::numeric, \
             $6, now(), now())",
        )
        .bind(tenant_id)
        .bind(entry_id)
        .bind(&line.account_id)
        .bind(line.debit.to_string())
        .bind(line.credit.to_string())
        .bind(line.description.as_deref())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    get_entry(conn, tenant_id, &entry_id.to_string())
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// Delete entry (Node: expense-linked entries rejected — check
/// happens in handler via expense_link_exists).
pub async fn delete_entry(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    id: &str,
) -> Result<bool, ApiError> {
    let res = sqlx::query("DELETE FROM \"JournalEntry\" WHERE tenant_id = $1 AND id::text = $2")
        .bind(tenant_id)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(res.rows_affected() > 0)
}

/// Report rows: per-account debit/credit sums for a period.
/// kind: trial (all) / pnl (income,expense) / bs (asset,liability,equity).
pub async fn report_rows(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    period_id: Option<&str>,
    kind: &str,
) -> Result<Vec<(Value, ReportRow)>, ApiError> {
    let type_filter = match kind {
        "pnl" => "AND a.type::text IN ('income','expense')",
        "bs" => "AND a.type::text IN ('asset','liability','equity')",
        _ => "",
    };
    let sql = format!(
        "SELECT row_to_json(a) AS acct, a.type::text AS atype, \
         COALESCE(SUM(l.debit),0)::text AS td, COALESCE(SUM(l.credit),0)::text AS tc \
         FROM \"Account\" a \
         LEFT JOIN \"JournalEntryLine\" l ON l.\"accountId\" = a.id AND l.tenant_id = $1 \
         LEFT JOIN \"JournalEntry\" e ON e.id = l.\"entryId\" AND e.tenant_id = $1 \
           AND ($2::text IS NULL OR e.\"periodId\"::text = $2) \
         WHERE a.tenant_id = $1 {type_filter} \
         GROUP BY a.id ORDER BY a.code"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(period_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut out = Vec::new();
    for r in rows {
        let Some(at) = AccountType::parse(&r.get::<String, _>("atype")) else {
            continue;
        };
        let parse = |s: String| s.parse::<Decimal>().unwrap_or(Decimal::ZERO);
        out.push((
            r.get::<Value, _>("acct"),
            ReportRow {
                account_type: at,
                total_debit: parse(r.get("td")),
                total_credit: parse(r.get("tc")),
            },
        ));
    }
    Ok(out)
}

/// Ledger lines for one account (+ account row).
pub async fn account_ledger(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    account_id: &str,
    period_id: Option<&str>,
) -> Result<Option<(Value, Vec<Value>, Decimal, Decimal)>, ApiError> {
    let acct = sqlx::query(
        "SELECT row_to_json(a) AS j FROM \"Account\" a \
         WHERE a.tenant_id = $1 AND a.id::text = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(account_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some(acct) = acct else { return Ok(None) };
    let rows = sqlx::query(
        "SELECT row_to_json(l) AS j, l.debit::text AS d, l.credit::text AS c \
         FROM \"JournalEntryLine\" l JOIN \"JournalEntry\" e \
           ON e.id = l.\"entryId\" AND e.tenant_id = $1 \
         WHERE l.tenant_id = $1 AND l.\"accountId\"::text = $2 \
           AND ($3::text IS NULL OR e.\"periodId\"::text = $3) \
         ORDER BY e.\"entryDate\", l.\"createdAt\"",
    )
    .bind(tenant_id)
    .bind(account_id)
    .bind(period_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let (mut td, mut tc) = (Decimal::ZERO, Decimal::ZERO);
    let mut entries = Vec::new();
    for r in rows {
        td += r
            .get::<String, _>("d")
            .parse::<Decimal>()
            .unwrap_or(Decimal::ZERO);
        tc += r
            .get::<String, _>("c")
            .parse::<Decimal>()
            .unwrap_or(Decimal::ZERO);
        entries.push(r.get::<Value, _>("j"));
    }
    Ok(Some((acct.get("j"), entries, td, tc)))
}

/// Generic tenant-scoped row_to_json list (accounts/periods/payslips).
pub async fn list_rows(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: &'static str,
    order_by: &'static str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT row_to_json(t) AS j FROM \"{table}\" t WHERE t.tenant_id = $1 ORDER BY {order_by}"
    );
    let rows = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get::<Value, _>("j")).collect())
}

/// Generic single row by id.
pub async fn get_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: &'static str,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT row_to_json(t) AS j FROM \"{table}\" t \
         WHERE t.tenant_id = $1 AND t.id::text = $2 LIMIT 1"
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.get::<Value, _>("j")))
}
