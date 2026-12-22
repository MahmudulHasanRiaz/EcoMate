//! Wave 24 journal writer (Node ensurePeriodTx + writeJournalTx
//! + createEntryTx gates) shared by backfill posters.

use rust_decimal::Decimal;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::repo_more::db_err;
use super::repo_wave24_salary::{bad, fmt_date, prev_day};

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

async fn find_period(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    date: &str,
) -> Result<Option<(String, String, bool)>, ApiError> {
    let row: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT id, name, \"isClosed\" FROM \"FinancialPeriod\" \
         WHERE tenant_id = $1::uuid AND \"startDate\" <= $2::timestamp \
         AND \"endDate\" >= $2::timestamp ORDER BY \"startDate\" DESC LIMIT 1",
    )
    .bind(tenant_id)
    .bind(date)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row)
}

/// Node ensurePeriodTx: covering period, else lazy month create
/// (overlap with a non-covering admin period blocks the create).
pub(super) async fn ensure_period(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    date: &str,
) -> Result<Option<(String, String, bool)>, ApiError> {
    if let Some(p) = find_period(conn, tenant_id, date).await? {
        return Ok(Some(p));
    }
    let (y, m) = (
        date.get(0..4)
            .and_then(|v| v.parse::<i32>().ok())
            .unwrap_or(1970),
        date.get(5..7)
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(1),
    );
    let start = fmt_date(y, m, 1);
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    let end = prev_day(&fmt_date(ny, nm, 1));
    let end_ts = format!("{end} 23:59:59.999");
    let overlap: Option<String> = sqlx::query_scalar(
        "SELECT id FROM \"FinancialPeriod\" WHERE tenant_id = $1::uuid \
         AND \"startDate\" <= $2::timestamp AND \"endDate\" >= $3::timestamp LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&end_ts)
    .bind(&start)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if overlap.is_some() {
        return find_period(conn, tenant_id, date).await;
    }
    let inserted: Option<(String, String, bool)> = sqlx::query_as(
        "INSERT INTO \"FinancialPeriod\" (tenant_id, id, name, \"startDate\", \
         \"endDate\", \"isClosed\", \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, gen_random_uuid(), $2, $3::timestamp, $4::timestamp, false, \
          (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id, \"startDate\", \"endDate\") DO NOTHING \
         RETURNING id, name, \"isClosed\"",
    )
    .bind(tenant_id)
    .bind(format!("{} {}", MONTHS[(m - 1) as usize], y))
    .bind(&start)
    .bind(&end_ts)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match inserted {
        Some(p) => Ok(Some(p)),
        None => find_period(conn, tenant_id, date).await,
    }
}

/// Node writeJournalTx + createEntryTx (period/account/group/date
/// gates, JE counter mint, entry + lines). Returns entry id.
#[allow(clippy::too_many_arguments)]
pub(super) async fn write_journal(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    legs: &[(String, Decimal, Decimal)],
    entry_date: &str,
    reference_no: &str,
    description: &str,
    actor: Option<&str>,
) -> Result<String, ApiError> {
    let total_debit: Decimal = legs.iter().map(|l| l.1).sum();
    let total_credit: Decimal = legs.iter().map(|l| l.2).sum();
    if legs.is_empty() || total_debit != total_credit {
        return Err(bad("payment journal entry is unbalanced or empty"));
    }
    let Some((period_id, period_name, is_closed)) =
        ensure_period(conn, tenant_id, entry_date).await?
    else {
        return Err(bad(format!("no financial period covers {entry_date}")));
    };
    if is_closed {
        return Err(bad(format!("financial period \"{period_name}\" is closed")));
    }
    // Account existence + group gate (createEntryTx).
    for (account_id, _, _) in legs {
        let row: Option<(String, String, bool)> = sqlx::query_as(
            "SELECT name, code, \"isGroup\" FROM \"Account\" \
             WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(account_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let Some((name, code, is_group)) = row else {
            return Err(ApiError::not_found_msg(format!(
                "Account with ID {account_id} not found"
            )));
        };
        if is_group {
            return Err(bad(format!(
                "Account \"{name}\" ({code}) is a group account and cannot be posted to directly"
            )));
        }
    }
    let date_str = format!(
        "{}{}{}",
        &entry_date[2..4],
        &entry_date[5..7],
        &entry_date[8..10]
    );
    let (counter_date, seq): (String, i64) = sqlx::query_as(
        "INSERT INTO \"OrderCounter\" (tenant_id, date, family, seq) \
         VALUES ($1::uuid, $2, 'JE', 1) \
         ON CONFLICT (tenant_id, date, family) \
         DO UPDATE SET seq = \"OrderCounter\".seq + 1 RETURNING date, seq",
    )
    .bind(tenant_id)
    .bind(&date_str)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let entry_no = format!("JE-{counter_date}-{seq:04}");
    let entry_id: String = sqlx::query_scalar(
        "INSERT INTO \"JournalEntry\" (tenant_id, id, \"entryNo\", \"periodId\", \
         \"entryDate\", description, \"totalDebit\", \"totalCredit\", \"isOpening\", \
         \"referenceNo\", \"createdBy\", \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, gen_random_uuid(), $2, $3, $4::timestamp, $5, $6::numeric, \
          $7::numeric, false, $8, $9, (now() AT TIME ZONE 'UTC'), \
          (now() AT TIME ZONE 'UTC')) RETURNING id",
    )
    .bind(tenant_id)
    .bind(&entry_no)
    .bind(&period_id)
    .bind(entry_date)
    .bind(description)
    .bind(total_debit.to_string())
    .bind(total_credit.to_string())
    .bind(reference_no)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    for (account_id, debit, credit) in legs {
        sqlx::query(
            "INSERT INTO \"JournalEntryLine\" (tenant_id, id, \"entryId\", \
             \"accountId\", debit, credit, description, \"createdAt\", \"updatedAt\") \
             VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4::numeric, $5::numeric, \
              $6, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
        )
        .bind(tenant_id)
        .bind(&entry_id)
        .bind(account_id)
        .bind(debit.to_string())
        .bind(credit.to_string())
        .bind(format!("{reference_no} leg"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(entry_id)
}
