//! Shared marketing journal posting (wave 23): ensure-account
//! by Node code constants (marketing.constants.ts), period
//! lookup, balanced 2-line journal insert.

use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::repo;

/// Account id by exact Node name.
pub(super) async fn account_by_name(
    conn: &mut PgConnection,
    t: Uuid,
    name: &str,
) -> Result<Option<Uuid>, ApiError> {
    let row: Option<(Uuid,)> = sqlx::query_as(
        "SELECT id FROM \"Account\" WHERE tenant_id=$1::uuid AND name=$2 \
         ORDER BY \"createdAt\" LIMIT 1",
    )
    .bind(t)
    .bind(name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}
/// Node ensureAccount: find by code, else create leaf
/// (marketing.constants.ts code/name/type).
pub(super) async fn require_account(
    conn: &mut PgConnection,
    t: Uuid,
    name: &str,
) -> Result<Uuid, ApiError> {
    let (code, kind) = match name {
        "Marketing Expenses" => ("marketing-expense", "expense"),
        "Marketing Prepaid Credit" => ("marketing-prepaid", "asset"),
        "Marketing Payable" => ("marketing-payable", "liability"),
        _ => {
            return account_by_name(conn, t, name).await?.ok_or_else(|| {
                ApiError::not_implemented(format!("marketing account absent: {name}"))
            });
        }
    };
    let row: Option<(Uuid,)> = sqlx::query_as(
        "SELECT id FROM \"Account\" WHERE tenant_id=$1::uuid AND code=$2 \
         ORDER BY \"createdAt\" LIMIT 1",
    )
    .bind(t)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((id,)) = row {
        return Ok(id);
    }
    let sql = format!(
        "INSERT INTO \"Account\" (id, tenant_id, code, name, type, \"isGroup\", \
         \"createdAt\", \"updatedAt\") VALUES (gen_random_uuid(), $1::uuid, $2, $3, \
         '{kind}', false, now(), now()) RETURNING id"
    );
    let (id,): (Uuid,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(code)
        .bind(name)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    Ok(id)
}

/// Open period covering a timestamp: (id, isClosed). Node picks
/// latest startDate <= date with endDate >= date.
pub(super) async fn period_for(
    conn: &mut PgConnection,
    t: Uuid,
    ts: &str,
) -> Result<Option<(Uuid, bool)>, ApiError> {
    sqlx::query_as(
        "SELECT id, \"isClosed\" FROM \"FinancialPeriod\" \
         WHERE tenant_id=$1::uuid AND \"startDate\" <= $2::timestamptz \
           AND \"endDate\" >= $2::timestamptz \
         ORDER BY \"startDate\" DESC LIMIT 1",
    )
    .bind(t)
    .bind(ts)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)
}

/// Balanced 2-line journal (Dr debit_acct / Cr credit_acct),
/// JE-YYMMDD-NNNN via OrderCounter 'JE' (accounting repo pattern;
/// Dhaka date = UTC+6). Returns (entry id, entryNo).
#[allow(clippy::too_many_arguments)]
pub(super) async fn post_journal(
    conn: &mut PgConnection,
    t: Uuid,
    period_id: Uuid,
    entry_ts: &str,
    description: &str,
    reference_no: &str,
    debit: (Uuid, &str),
    credit: (Uuid, &str),
    amount: Decimal,
) -> Result<(Uuid, String), ApiError> {
    let dhaka = time::OffsetDateTime::now_utc() + time::Duration::hours(6);
    let date_str = format!(
        "{:02}{:02}{:02}",
        dhaka.year().rem_euclid(100),
        u8::from(dhaka.month()),
        dhaka.day()
    );
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO \"OrderCounter\" (tenant_id, date, family, seq) \
         VALUES ($1::uuid, $2, 'JE', 1) \
         ON CONFLICT (tenant_id, date, family) \
         DO UPDATE SET seq = \"OrderCounter\".seq + 1 RETURNING seq",
    )
    .bind(t)
    .bind(&date_str)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let entry_no = format!("JE-{date_str}-{seq:04}");
    let entry_id: Uuid = sqlx::query_scalar(
        "INSERT INTO \"JournalEntry\" (tenant_id, id, \"entryNo\", \"periodId\", \
         \"entryDate\", description, \"totalDebit\", \"totalCredit\", \"isOpening\", \
         \"referenceNo\", \"createdBy\", \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, gen_random_uuid(), $2, $3, \
          ($4::timestamptz AT TIME ZONE 'UTC'), $5, $6::numeric, $6::numeric, \
          false, $7, NULL, now(), now()) RETURNING id",
    )
    .bind(t)
    .bind(&entry_no)
    .bind(period_id)
    .bind(entry_ts)
    .bind(description)
    .bind(amount.to_string())
    .bind(reference_no)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    for (acct, dr, cr, desc) in [
        (debit.0, amount, Decimal::ZERO, debit.1),
        (credit.0, Decimal::ZERO, amount, credit.1),
    ] {
        sqlx::query(
            "INSERT INTO \"JournalEntryLine\" (tenant_id, id, \"entryId\", \
             \"accountId\", debit, credit, description, \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4::numeric, \
                     $5::numeric, $6, now(), now())",
        )
        .bind(t)
        .bind(entry_id)
        .bind(acct)
        .bind(dr.to_string())
        .bind(cr.to_string())
        .bind(desc)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    Ok((entry_id, entry_no))
}
pub(super) async fn journal_json(
    conn: &mut PgConnection,
    t: Uuid,
    entry_id: Uuid,
) -> Result<Value, ApiError> {
    Ok(repo::one(conn, t, "JournalEntry", entry_id)
        .await?
        .unwrap_or(Value::Null))
}
