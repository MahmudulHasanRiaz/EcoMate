//! Wave 24 payment-journal backfill posters (Node
//! payment-journal.service + accounting-drizzle.repository
//! postOrder/Payroll/SupplierPayment, main). Exact Decimal
//! money, tenant_id = $1::uuid everywhere, anchor FOR UPDATE +
//! conditional journalEntryId stamp = exactly-once.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use uuid::Uuid;

use super::dto::ApiError;
use super::repo_more::db_err;
use super::repo_wave24_journal::write_journal;
use super::repo_wave24_salary::{bad, dhaka_date, fmt_date, parse_ts, round2};

// ── Payment-journal backfill ────────────────────────────────────────

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Order,
    Payroll,
    Supplier,
}
impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Order => "order",
            Kind::Payroll => "payroll",
            Kind::Supplier => "supplier",
        }
    }
    fn table(self) -> &'static str {
        match self {
            Kind::Order => "\"Payment\"",
            Kind::Payroll => "\"PayrollPayment\"",
            Kind::Supplier => "\"SupplierPayment\"",
        }
    }
}

pub struct Candidate {
    pub kind: Kind,
    pub id: String,
    pub amount: String,
}

/// Node backfillScan: three candidate scans, per-kind cap.
pub async fn backfill_scan(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    per_kind: i64,
) -> Result<Vec<Candidate>, ApiError> {
    let mut out = Vec::new();
    let scans: [(Kind, &str); 3] = [
        (
            Kind::Payroll,
            "SELECT id, amount::text AS amount FROM \"PayrollPayment\" \
             WHERE tenant_id = $1::uuid AND \"journalEntryId\" IS NULL \
             AND \"voidedAt\" IS NULL AND \"accountId\" IS NOT NULL \
             ORDER BY \"paidAt\" DESC, id DESC LIMIT $2",
        ),
        (
            Kind::Supplier,
            "SELECT id, amount::text AS amount FROM \"SupplierPayment\" \
             WHERE tenant_id = $1::uuid AND \"journalEntryId\" IS NULL \
             AND \"accountId\" IS NOT NULL \
             ORDER BY \"paidAt\" DESC, id DESC LIMIT $2",
        ),
        (
            Kind::Order,
            "SELECT id, amount::text AS amount FROM \"Payment\" \
             WHERE tenant_id = $1::uuid AND \"journalEntryId\" IS NULL \
             AND status::text = 'PAID' AND \"accountId\" IS NOT NULL \
             AND amount > 0 ORDER BY \"recordedAt\" DESC, id DESC LIMIT $2",
        ),
    ];
    for (kind, sql) in scans {
        let rows: Vec<(String, String)> = sqlx::query_as(sql)
            .bind(tenant_id)
            .bind(per_kind)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
        out.extend(
            rows.into_iter()
                .map(|(id, amount)| Candidate { kind, id, amount }),
        );
    }
    Ok(out)
}

fn outcome(status: &str, journal: Option<&str>, reason: Option<&str>) -> Value {
    let mut v = json!({"status": status, "journalEntryId": journal});
    if let Some(r) = reason {
        v["reason"] = json!(r);
    }
    v
}
fn skip(reason: &str) -> Value {
    outcome("skipped", None, Some(reason))
}

async fn journal_enabled(conn: &mut PgConnection, tenant_id: Uuid) -> Result<bool, ApiError> {
    let v: Option<String> = sqlx::query_scalar(
        "SELECT value FROM \"SystemSetting\" WHERE tenant_id = $1::uuid AND key = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind("accounting_enabled")
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(v.as_deref() == Some("true"))
}

async fn ensure_account(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    code: &str,
    name: &str,
    ty: &str,
) -> Result<String, ApiError> {
    sqlx::query(
        "INSERT INTO \"Account\" (tenant_id, id, code, name, type, \"isGroup\", \
         \"isSystem\", \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, gen_random_uuid(), $2, $3, $4::\"AccountType\", false, true, \
          (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id, code) DO NOTHING",
    )
    .bind(tenant_id)
    .bind(code)
    .bind(name)
    .bind(ty)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query_scalar(
        "SELECT id FROM \"Account\" WHERE tenant_id = $1::uuid AND code = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(code)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)
}

struct Draft {
    debit_key: &'static str,
    credit_key: &'static str,
    amount: Decimal,
    asset_account_id: String,
    entry_date: String,
    reference_no: String,
    description: String,
    actor: Option<String>,
}

/// One poster (Node postAnchored): lock anchor, guard chain in
/// `load`, dry-run stops before any write, else resolve system
/// accounts, write journal, conditional anchor stamp.
pub async fn post_candidate(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    kind: Kind,
    id: &str,
    dry_run: bool,
) -> Result<Value, ApiError> {
    let lock = if dry_run { "" } else { " FOR UPDATE OF a" };
    let (select, draft_or_outcome) = match kind {
        Kind::Order => (
            "a.id, a.\"journalEntryId\", a.status::text AS status, a.\"gatewayCode\", \
             a.\"accountId\", a.amount::text AS amount, a.\"recordedBy\", \
             COALESCE(a.\"recordedAt\", a.\"createdAt\")::text AS \"when\", \
             (SELECT o.\"displayId\" FROM \"Order\" o WHERE o.id = a.\"orderId\" \
              AND o.tenant_id = $1::uuid) AS \"orderDisplayId\", \
             (SELECT o.\"paymentOptionType\"::text FROM \"Order\" o \
              WHERE o.id = a.\"orderId\" AND o.tenant_id = $1::uuid) AS \"orderPayType\"",
            0,
        ),
        Kind::Payroll => (
            "a.id, a.\"journalEntryId\", a.\"voidedAt\"::text AS \"voidedAt\", \
             a.\"accountId\", a.amount::text AS amount, a.\"paidAt\"::text AS \"when\", \
             a.method, a.\"recordedById\", a.\"payslipId\", \
             (SELECT ps.\"periodKey\" FROM \"Payslip\" ps WHERE ps.id = a.\"payslipId\" \
              AND ps.tenant_id = $1::uuid) AS \"periodKey\"",
            1,
        ),
        Kind::Supplier => (
            "a.id, a.\"journalEntryId\", a.\"accountId\", a.amount::text AS amount, \
             a.\"paidAt\"::text AS \"when\", a.\"paymentMethod\", a.\"supplierId\", \
             (SELECT s.name FROM \"Supplier\" s WHERE s.id = a.\"supplierId\" \
              AND s.tenant_id = $1::uuid) AS \"supplierName\"",
            2,
        ),
    };
    let _ = draft_or_outcome;
    let sql = format!(
        "SELECT {select} FROM {} a WHERE a.tenant_id = $1::uuid AND a.id = $2{lock}",
        kind.table()
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some(row) = row else {
        return Ok(skip("payment_not_found"));
    };
    if let Some(j) = row.get::<Option<String>, _>("journalEntryId") {
        return Ok(outcome("adopted", Some(&j), None));
    }
    let get_s = |k: &str| row.get::<Option<String>, _>(k);
    let amount_raw: Decimal = row
        .get::<String, _>("amount")
        .parse()
        .unwrap_or(Decimal::ZERO);
    // Guard chain per kind, Node order.
    let draft = match kind {
        Kind::Order => {
            if get_s("status").as_deref() != Some("PAID") {
                return Ok(skip("payment_not_recorded"));
            }
            if get_s("orderPayType").as_deref() == Some("CASH_ON_DELIVERY")
                && get_s("gatewayCode").as_deref() == Some("cash")
            {
                return Ok(skip("cod_receipt_posted_by_settlement"));
            }
            let Some(asset) = get_s("accountId") else {
                return Ok(skip("no_mapped_account"));
            };
            if !journal_enabled(conn, tenant_id).await? {
                return Ok(skip("accounting_disabled"));
            }
            let display = get_s("orderDisplayId");
            Draft {
                debit_key: "asset",
                credit_key: "contra",
                amount: amount_raw,
                asset_account_id: asset,
                entry_date: entry_date_of(&get_s("when")),
                reference_no: format!("PAY-{id}"),
                description: format!(
                    "Order payment received{} ({})",
                    display.map(|d| format!(" — {d}")).unwrap_or_default(),
                    get_s("gatewayCode").unwrap_or_default()
                ),
                actor: get_s("recordedBy")
                    .map(|t| t.strip_prefix("staff:").map(str::to_string).unwrap_or(t)),
            }
        }
        Kind::Payroll => {
            if get_s("voidedAt").is_some() {
                return Ok(skip("payment_voided"));
            }
            let Some(asset) = get_s("accountId") else {
                return Ok(skip("no_mapped_account"));
            };
            if !journal_enabled(conn, tenant_id).await? {
                return Ok(skip("accounting_disabled"));
            }
            Draft {
                debit_key: "expense",
                credit_key: "asset",
                amount: amount_raw,
                asset_account_id: asset,
                entry_date: entry_date_of(&get_s("when")),
                reference_no: format!("PRL-{id}"),
                description: format!(
                    "Salary payment — payslip {}{}",
                    get_s("periodKey")
                        .or_else(|| get_s("payslipId"))
                        .unwrap_or_default(),
                    get_s("method")
                        .map(|m| format!(" via {m}"))
                        .unwrap_or_default()
                ),
                actor: get_s("recordedById"),
            }
        }
        Kind::Supplier => {
            let Some(asset) = get_s("accountId") else {
                return Ok(skip("no_mapped_account"));
            };
            if !journal_enabled(conn, tenant_id).await? {
                return Ok(skip("accounting_disabled"));
            }
            Draft {
                debit_key: "payable",
                credit_key: "asset",
                amount: amount_raw,
                asset_account_id: asset,
                entry_date: entry_date_of(&get_s("when")),
                reference_no: format!("SUP-{id}"),
                description: format!(
                    "Supplier payment — {}{}",
                    get_s("supplierName")
                        .or_else(|| get_s("supplierId"))
                        .unwrap_or_default(),
                    get_s("paymentMethod")
                        .map(|m| format!(" via {m}"))
                        .unwrap_or_default()
                ),
                actor: None,
            }
        }
    };
    // exactTwoLeg: |rounded| <= 0.01 posts nothing.
    let value = round2(draft.amount);
    if value.abs() <= Decimal::new(1, 2) {
        return Ok(skip("zero_amount"));
    }
    if dry_run {
        return Ok(outcome("would_post", None, Some("dry_run")));
    }
    let magnitude = value.abs();
    let (dr_key, cr_key) = if value > Decimal::ZERO {
        (draft.debit_key, draft.credit_key)
    } else {
        (draft.credit_key, draft.debit_key)
    };
    let mut resolved: Vec<String> = Vec::new();
    for key in [dr_key, cr_key] {
        let account_id = match key {
            "asset" => draft.asset_account_id.clone(),
            "contra" => {
                ensure_account(
                    conn,
                    tenant_id,
                    "courier-cod-clearing",
                    "COD Cash Clearing",
                    "liability",
                )
                .await?
            }
            "expense" => {
                ensure_account(
                    conn,
                    tenant_id,
                    "salary-expense",
                    "Salaries & Compensation Expense",
                    "expense",
                )
                .await?
            }
            _ => {
                ensure_account(
                    conn,
                    tenant_id,
                    "supplier-payable",
                    "Supplier Payable",
                    "liability",
                )
                .await?
            }
        };
        resolved.push(account_id);
    }
    let (dr_id, cr_id) = (resolved[0].clone(), resolved[1].clone());
    let legs = vec![
        (dr_id, magnitude, Decimal::ZERO),
        (cr_id, Decimal::ZERO, magnitude),
    ];
    let journal_id = write_journal(
        conn,
        tenant_id,
        &legs,
        &draft.entry_date,
        &draft.reference_no,
        &draft.description,
        draft.actor.as_deref(),
    )
    .await?;
    let stamp_sql = format!(
        "UPDATE {} SET \"journalEntryId\" = $3 \
         WHERE tenant_id = $1::uuid AND id = $2 AND \"journalEntryId\" IS NULL \
         RETURNING id",
        kind.table()
    );
    let stamped: Option<String> = sqlx::query_scalar(AssertSqlSafe(stamp_sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(&journal_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if stamped.is_none() {
        return Err(bad(format!(
            "journal anchor {} {id} was already stamped; rolling back duplicate entry",
            kind.table()
        )));
    }
    Ok(outcome("posted", Some(&journal_id), None))
}

fn entry_date_of(when: &Option<String>) -> String {
    // Stored TIMESTAMP is wall-UTC; Dhaka date = +6h calendar day.
    match when.as_deref().and_then(parse_ts) {
        Some(t) => {
            let (y, m, d) = dhaka_date(t);
            fmt_date(y, m, d)
        }
        None => {
            let (y, m, d) = dhaka_date(time::OffsetDateTime::now_utc());
            fmt_date(y, m, d)
        }
    }
}

/// Compensating reversal (Node reverseAnchored): mirror the
/// original entry's lines on its own accounts, stamp
/// reversalJournalEntryId exactly-once. Adopted/skipped outcomes
/// mirror Node; caller (try*) never lets this break the money.
pub async fn reverse_candidate(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    kind: Kind,
    id: &str,
    reason: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT \"journalEntryId\", \"reversalJournalEntryId\" FROM {} \
         WHERE tenant_id = $1::uuid AND id = $2 FOR UPDATE",
        kind.table()
    );
    let row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some(row) = row else {
        return Ok(skip("payment_not_found"));
    };
    if let Some(rev) = row.get::<Option<String>, _>("reversalJournalEntryId") {
        return Ok(outcome("adopted", Some(&rev), None));
    }
    let Some(journal_id) = row.get::<Option<String>, _>("journalEntryId") else {
        return Ok(skip("nothing_to_reverse"));
    };
    if !journal_enabled(conn, tenant_id).await? {
        return Ok(skip("accounting_disabled"));
    }
    let source: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT \"entryNo\", \"referenceNo\" FROM \"JournalEntry\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(&journal_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((entry_no, reference_no)) = source else {
        return Ok(skip("journal_entry_not_found"));
    };
    let lines: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT \"accountId\", debit::text, credit::text \
         FROM \"JournalEntryLine\" WHERE tenant_id = $1::uuid \
         AND \"entryId\" = $2 ORDER BY id ASC",
    )
    .bind(tenant_id)
    .bind(&journal_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    // Mirror: debit <-> credit, exact Decimal (Node money()).
    let legs: Vec<(String, Decimal, Decimal)> = lines
        .into_iter()
        .map(|(account, debit, credit)| {
            (
                account,
                round2(credit.parse().unwrap_or(Decimal::ZERO)),
                round2(debit.parse().unwrap_or(Decimal::ZERO)),
            )
        })
        .collect();
    let prefix = match kind {
        Kind::Order => "PAY",
        Kind::Payroll => "PRL",
        Kind::Supplier => "SUP",
    };
    let description = format!(
        "Reversal of {entry_no}{} — {reason}",
        reference_no.map(|r| format!(" ({r})")).unwrap_or_default()
    );
    let reversal_id = write_journal(
        conn,
        tenant_id,
        &legs,
        &entry_date_of(&None),
        &format!("{prefix}-{id}-REV"),
        &description,
        None,
    )
    .await?;
    let stamp_sql = format!(
        "UPDATE {} SET \"reversalJournalEntryId\" = $3 \
         WHERE tenant_id = $1::uuid AND id = $2 \
         AND \"reversalJournalEntryId\" IS NULL RETURNING id",
        kind.table()
    );
    let stamped: Option<String> = sqlx::query_scalar(AssertSqlSafe(stamp_sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .bind(&reversal_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    if stamped.is_none() {
        return Err(bad(format!(
            "journal reversal anchor {} {id} was already stamped; rolling back duplicate entry",
            kind.table()
        )));
    }
    Ok(outcome("reversed", Some(&reversal_id), None))
}
