//! Wave 18 courier money legs: adjustments create/reverse,
//! discard, reclaim-stale, finalize (claim+snapshot phase),
//! repair/post accounting, journal posting, cascade, cost
//! write-back. Node evidence: courier-settlement-money-drizzle
//! .repository.ts + adjustments.service.ts (source class) +
//! accounting/courier-accounting.ts. Exact Decimal text binds,
//! tenant_id=$1::uuid, conditional CAS claims, one tx per phase
//! (accounting posts after finalize commit, failure honest).

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::courier_logic::correction_entry;
use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::{dec_text, num, round2};
use super::repo_courier_write::{record_activity, refresh_invoice_state};

#[allow(dead_code)]
pub(super) const NOW: &str = "(now() AT TIME ZONE 'UTC')";
pub(super) const FINALIZED: [&str; 5] = [
    "ACCOUNTING_POSTED",
    "FINALIZED_PENDING_ACCOUNTING",
    "ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED",
    "ADJUSTED",
    "RECONCILED",
];
const PRE_FINALIZE: [&str; 7] = [
    "UPLOADED",
    "ANALYZED",
    "MAPPING_REQUIRED",
    "IMPORTING",
    "READY_FOR_REVIEW",
    "REVIEW_REQUIRED",
    "ISSUE_FOUND",
];

pub(super) async fn setting(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    key: &str,
) -> Result<Option<String>, ApiError> {
    let v: Option<Option<String>> = sqlx::query_scalar(
        "SELECT value FROM \"SystemSetting\" \
         WHERE tenant_id = $1::uuid AND key = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(key)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(v.flatten())
}

pub(super) async fn threshold(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Decimal, ApiError> {
    let raw = setting(conn, tenant_id, "courier_settlement_residual_threshold").await?;
    let v = raw
        .and_then(|s| s.parse::<Decimal>().ok())
        .filter(|d| *d > Decimal::ZERO)
        .unwrap_or_else(|| Decimal::from(100));
    Ok(v)
}

async fn ensure_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    code: &str,
    name: &str,
    ty: &str,
) -> Result<String, ApiError> {
    sqlx::query(
        "INSERT INTO \"Account\" (tenant_id, id, code, name, type, \"isActive\", \
         \"isGroup\", \"isSystem\", \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, gen_random_uuid(), $2, $3, $4::\"AccountType\", true, \
         false, false, (now() AT TIME ZONE 'UTC'), \
         (now() AT TIME ZONE 'UTC')) ON CONFLICT (tenant_id, code) DO NOTHING",
    )
    .bind(tenant_id)
    .bind(code)
    .bind(name)
    .bind(ty)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let id: String = sqlx::query_scalar(
        "SELECT id FROM \"Account\" WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(code)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(id)
}

async fn cash_account(conn: &mut PgConnection, tenant_id: Uuid) -> Result<String, ApiError> {
    if let Some(configured) = setting(conn, tenant_id, "courier_settlement_cash_account_id").await?
    {
        let row = sqlx::query(
            "SELECT id, \"isGroup\" FROM \"Account\" \
             WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
        )
        .bind(tenant_id)
        .bind(&configured)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if let Some(row) = row
            && !row.get::<bool, _>("isGroup")
        {
            return Ok(row.get("id"));
        }
    }
    ensure_account(conn, tenant_id, "courier-cash", "Cash & Bank", "asset").await
}

/// Dhaka (UTC+6) date parts for JE numbering / entry dates.
fn dhaka_ymd() -> (i32, u32, u32) {
    let now = time::OffsetDateTime::now_utc() + time::Duration::hours(6);
    (now.year(), now.month() as u32, now.day() as u32)
}

/// writeEntry: open-period gate + lazy accounts + journal insert.
#[allow(clippy::too_many_arguments)]
pub(super) async fn write_journal(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    lines: &[(&str, Decimal, Decimal)],
    entry_date_iso: &str,
    reference_no: &str,
    description: &str,
    actor: Option<&str>,
) -> Result<String, ApiError> {
    let period = sqlx::query(
        "SELECT id, \"isClosed\" FROM \"FinancialPeriod\" \
         WHERE tenant_id = $1::uuid \
         AND \"startDate\" <= ($2::timestamptz AT TIME ZONE 'UTC') \
         AND \"endDate\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
         ORDER BY \"startDate\" DESC LIMIT 1",
    )
    .bind(tenant_id)
    .bind(entry_date_iso)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let period_id = match period {
        Some(p) if !p.get::<bool, _>("isClosed") => p.get::<String, _>("id"),
        _ => {
            return Err(ApiError::bad(format!(
                "No open financial period for {}",
                &entry_date_iso[..10.min(entry_date_iso.len())]
            )));
        }
    };
    let mut account_ids = std::collections::HashMap::new();
    account_ids.insert("cash", cash_account(conn, tenant_id).await?);
    account_ids.insert(
        "expense",
        ensure_account(
            conn,
            tenant_id,
            "courier-expense",
            "Courier & Fulfillment Expense",
            "expense",
        )
        .await?,
    );
    account_ids.insert(
        "clearing",
        ensure_account(
            conn,
            tenant_id,
            "courier-cod-clearing",
            "COD Cash Clearing",
            "liability",
        )
        .await?,
    );
    account_ids.insert(
        "variance",
        ensure_account(
            conn,
            tenant_id,
            "courier-settlement-variance",
            "Courier Settlement Variance",
            "expense",
        )
        .await?,
    );
    let (y, m, d) = dhaka_ymd();
    let date_str = format!("{:02}{:02}{:02}", y.rem_euclid(100), m, d);
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO \"OrderCounter\" (tenant_id, date, family, seq) \
         VALUES ($1::uuid, $2, 'JE', 1) \
         ON CONFLICT (tenant_id, date, family) \
         DO UPDATE SET seq = \"OrderCounter\".seq + 1 RETURNING seq",
    )
    .bind(tenant_id)
    .bind(&date_str)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let total_debit: Decimal = lines.iter().map(|l| l.1).sum();
    let total_credit: Decimal = lines.iter().map(|l| l.2).sum();
    let entry_id: Uuid = sqlx::query_scalar(
        "INSERT INTO \"JournalEntry\" (tenant_id, id, \"entryNo\", \"periodId\", \
         \"entryDate\", description, \"totalDebit\", \"totalCredit\", \
         \"isOpening\", \"referenceNo\", \"createdBy\", \"createdAt\", \
         \"updatedAt\") VALUES ($1::uuid, gen_random_uuid(), $2, $3::uuid, \
         ($4::timestamptz AT TIME ZONE 'UTC'), $5, $6::numeric, $7::numeric, \
         false, $8, $9, (now() AT TIME ZONE 'UTC'), \
         (now() AT TIME ZONE 'UTC')) RETURNING id",
    )
    .bind(tenant_id)
    .bind(format!("JE-{date_str}-{seq:04}"))
    .bind(&period_id)
    .bind(entry_date_iso)
    .bind(description)
    .bind(total_debit.to_string())
    .bind(total_credit.to_string())
    .bind(reference_no)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    for (account, debit, credit) in lines {
        sqlx::query(
            "INSERT INTO \"JournalEntryLine\" (tenant_id, id, \"entryId\", \
             \"accountId\", debit, credit, description, \"createdAt\", \
             \"updatedAt\") VALUES ($1::uuid, gen_random_uuid(), $2, $3::uuid, \
             $4::numeric, $5::numeric, $6, (now() AT TIME ZONE 'UTC'), \
             (now() AT TIME ZONE 'UTC'))",
        )
        .bind(tenant_id)
        .bind(entry_id)
        .bind(&account_ids[account])
        .bind(debit.to_string())
        .bind(credit.to_string())
        .bind(format!("{account} leg — {reference_no}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(entry_id.to_string())
}

fn dhaka_entry_date_iso() -> String {
    let (y, m, d) = dhaka_ymd();
    format!("{y:04}-{m:02}-{d:02}T00:00:00.000Z")
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn post_correction(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    delta_g: Decimal,
    delta_c: Decimal,
    delta_n: Decimal,
    counterpart: Option<&str>,
    reference_no: &str,
    description: &str,
    actor: Option<&str>,
) -> Result<String, ApiError> {
    let entry = correction_entry(
        delta_g,
        delta_c,
        delta_n,
        counterpart,
        threshold(conn, tenant_id).await?,
    );
    if entry.rejected {
        return Err(ApiError::bad(
            entry
                .rejection_reason
                .unwrap_or_else(|| "Correction rejected".into()),
        ));
    }
    write_journal(
        conn,
        tenant_id,
        &entry.lines,
        &dhaka_entry_date_iso(),
        reference_no,
        description,
        actor,
    )
    .await
}

/// Aggregate DATA non-superseded totals (aggregateTotalsTx).
pub(super) async fn aggregate_totals(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
) -> Result<Value, ApiError> {
    let row = sqlx::query(
        "SELECT COALESCE(SUM(\"effectiveCollected\"),0)::text AS collected, \
         COALESCE(SUM(\"effectiveCharges\"),0)::text AS charges, \
         COALESCE(SUM(\"effectiveNet\"),0)::text AS net, \
         COALESCE(SUM(\"effectiveNet\") FILTER (WHERE \"effectiveNet\" > 0),0)::text AS recv, \
         COALESCE(SUM(\"effectiveNet\") FILTER (WHERE \"effectiveNet\" < 0),0)::text AS disb \
         FROM \"CourierSettlementRow\" WHERE tenant_id = $1::uuid \
         AND \"invoiceId\" = $2 AND \"rowClass\"::text = 'DATA' \
         AND \"supersededByRowId\" IS NULL",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let (c, ch, n) = (
        round2(dec_text(row.get("collected"))),
        round2(dec_text(row.get("charges"))),
        round2(dec_text(row.get("net"))),
    );
    Ok(
        json!({"collected": num(c), "charges": num(ch), "net": num(n),
        "residual": num(round2(c - ch - n)),
        "cashReceived": num(round2(dec_text(row.get("recv")))),
        "cashDisbursed": num(round2(-dec_text(row.get("disb"))))}),
    )
}

/// afterCascadeTx.
pub(super) async fn after_cascade(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    actor: Option<&str>,
) -> Result<(), ApiError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM \"CourierSettlementAdjustment\" \
         WHERE tenant_id = $1::uuid AND \"invoiceId\" = $2 \
         AND \"reversalOfId\" IS NULL",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let state: Option<String> = sqlx::query_scalar(
        "SELECT state::text FROM \"CourierSettlementInvoice\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1 FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(invoice_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let pre = state.as_deref().is_some_and(|s| PRE_FINALIZE.contains(&s));
    if pre {
        refresh_invoice_state(conn, tenant_id, invoice_id, actor).await?;
    }
    let totals = aggregate_totals(conn, tenant_id, invoice_id).await?;
    let sql = if pre {
        "UPDATE \"CourierSettlementInvoice\" SET \"effectiveTotals\" = $3::jsonb, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2"
    } else {
        "UPDATE \"CourierSettlementInvoice\" SET \"effectiveTotals\" = $3::jsonb, \
         state = 'ADJUSTED'::\"CourierSettlementInvoiceState\", \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2"
    };
    sqlx::query(sql)
        .bind(tenant_id)
        .bind(invoice_id)
        .bind(totals.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    record_activity(
        conn,
        tenant_id,
        invoice_id,
        "ADJUSTED",
        actor,
        json!({"adjustmentCount": count}),
        None,
    )
    .await
}

/// writeBackManyTx: absolute shippingCost recompute. Returns
/// number of orders written.
pub(super) async fn write_back_many(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    order_ids: &[String],
    actor: Option<&str>,
) -> Result<usize, ApiError> {
    if order_ids.is_empty() {
        return Ok(0);
    }
    let rows = sqlx::query(
        "SELECT r.\"invoiceId\", i.state::text AS state, \
         r.\"rowClass\"::text AS \"rowClass\", r.\"orderId\", \
         r.\"supersededByRowId\", r.\"effectiveCharges\"::text AS eff, \
         r.\"declaredCharges\"::text AS decl \
         FROM \"CourierSettlementRow\" r \
         JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
         AND i.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid AND r.\"orderId\" = ANY($2::text[])",
    )
    .bind(tenant_id)
    .bind(order_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let orders = sqlx::query(
        "SELECT id, \"shippingCost\"::text AS cost, \"shippingCostSource\", \
         timeline FROM \"Order\" WHERE tenant_id = $1::uuid \
         AND id = ANY($2::text[]) ORDER BY id ASC FOR UPDATE",
    )
    .bind(tenant_id)
    .bind(order_ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut written = 0usize;
    for order_id in order_ids {
        let order_rows: Vec<_> = rows
            .iter()
            .filter(|r| r.get::<Option<String>, _>("orderId").as_deref() == Some(order_id.as_str()))
            .collect();
        let contributing: Vec<_> = order_rows
            .iter()
            .filter(|r| {
                FINALIZED.contains(&r.get::<String, _>("state").as_str())
                    && r.get::<String, _>("rowClass") == "DATA"
                    && r.get::<Option<String>, _>("supersededByRowId").is_none()
            })
            .collect();
        if contributing.is_empty() {
            continue;
        }
        let Some(order) = orders
            .iter()
            .find(|o| o.get::<String, _>("id") == *order_id)
        else {
            continue;
        };
        let projection = round2(contributing.iter().map(|r| dec_text(r.get("eff"))).sum());
        let zero_declared = contributing
            .iter()
            .filter(|r| dec_text(r.get("decl")).abs() <= Decimal::new(5, 3))
            .count();
        let before_value = order
            .get::<Option<String>, _>("cost")
            .map(|s| dec_text(Some(s)));
        let before_source: Option<String> = order.get("shippingCostSource");
        let mut timeline = order
            .get::<Option<Value>, _>("timeline")
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default();
        timeline.push(json!({
            "status": "Courier cost updated", "timestamp": ts,
            "note": format!("Courier invoice: shipping cost {} ({}) → {} (courier_invoice)",
                before_value.map(|v| num(v).to_string())
                    .unwrap_or_else(|| "—".into()),
                before_source.as_deref().unwrap_or("none"), num(projection)),
            "actor": actor,
        }));
        sqlx::query(
            "UPDATE \"Order\" SET \"shippingCost\" = $3::numeric, \
             \"shippingCostSource\" = 'courier_invoice', timeline = $4::jsonb, \
             \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
             WHERE tenant_id = $1::uuid AND id = $2",
        )
        .bind(tenant_id)
        .bind(order_id)
        .bind(projection.to_string())
        .bind(Value::Array(timeline).to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        if projection == Decimal::ZERO
            && zero_declared > 0
            && let Some(source) = order_rows.iter().find(|r| {
                r.get::<Option<String>, _>("supersededByRowId").is_none()
                    && FINALIZED.contains(&r.get::<String, _>("state").as_str())
            })
        {
            sqlx::query(
                "INSERT INTO \"CourierSettlementException\" (tenant_id, id, \
                 \"invoiceId\", \"orderId\", \"ruleId\", severity, blocked, \
                 status, message, context, \"createdAt\", \"updatedAt\") VALUES \
                 ($1::uuid, gen_random_uuid(), $2, $3, 'ZERO_COST_REVIEW', \
                 'yellow', false, 'open', $4, $5::jsonb, \
                 (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))",
            )
            .bind(tenant_id)
            .bind(source.get::<String, _>("invoiceId"))
            .bind(order_id)
            .bind("Invoice covers the order but declares no courier charge; the 0 projection is recorded.")
            .bind(json!({"orderId": order_id,
                "projection": num(projection)}).to_string())
            .execute(&mut *conn).await.map_err(db_err)?;
        }
        written += 1;
    }
    Ok(written)
}
