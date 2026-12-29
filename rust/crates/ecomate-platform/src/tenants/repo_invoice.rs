//! Change-plan invoice mint (Node tenants.money mintInvoice +
//! credit-note legs). Exact integer poisha.

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::pure::{DAY_MS, fmt_poisha, parse_poisha, tax_poisha, wall_ms};
use super::repo::db_err;
use super::repo_lifecycle::bad;
use crate::error::ApiError;
use crate::rowjson::{Col, Kind, obj_json};

const INVOICE_COLS: &[Col] = &[
    ("id", Kind::V),
    ("tenantId", Kind::V),
    ("subscriptionId", Kind::V),
    ("number", Kind::V),
    ("status", Kind::V),
    ("subtotal", Kind::M),
    ("discount", Kind::M),
    ("tax", Kind::M),
    ("total", Kind::M),
    ("currency", Kind::V),
    ("dueAt", Kind::D),
    ("paidAt", Kind::D),
    ("periodStart", Kind::D),
    ("periodEnd", Kind::D),
    ("notes", Kind::V),
    ("kind", Kind::V),
    ("metadata", Kind::V),
    ("createdAt", Kind::D),
    ("updatedAt", Kind::D),
];

const INVOICE_LINE_COLS: &[Col] = &[
    ("id", Kind::V),
    ("invoiceId", Kind::V),
    ("description", Kind::V),
    ("quantity", Kind::V),
    ("unitPrice", Kind::M),
    ("amount", Kind::M),
];

pub(super) async fn insert_credit_note(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    amount_poisha: i128,
    currency: &str,
    reason: &str,
    applied_invoice_id: Option<Uuid>,
    now: i64,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "CreditNote" (id, "tenantId", amount, currency,
             reason, "appliedInvoiceId", "createdAt")
           VALUES ($1,$2,$3::numeric,$4,$5,$6,$7::timestamp)"#,
    )
    .bind(Uuid::new_v4().to_string())
    .bind(tenant_id.to_string())
    .bind(fmt_poisha(amount_poisha))
    .bind(currency)
    .bind(reason)
    .bind(applied_invoice_id.map(|v| v.to_string()))
    .bind(wall_ms(now))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// (total, paid, credit, remaining) poisha + status + number.
async fn invoice_balance(
    conn: &mut PgConnection,
    invoice_id: Uuid,
) -> Result<(i128, i128, i128, i128, String, String), ApiError> {
    let row: Option<(String, String, String, String, String)> = sqlx::query_as(
        r#"SELECT i.total::text, i.status::text, i.number,
             COALESCE((SELECT sum(amount) FROM "Payment"
                       WHERE "invoiceId"::text = i.id::text), 0)::text,
             COALESCE((SELECT sum(amount) FROM "CreditNote"
                       WHERE "appliedInvoiceId"::text = i.id::text), 0)::text
           FROM "Invoice" i WHERE i.id = $1 LIMIT 1"#,
    )
    .bind(invoice_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (total, status, number, paid, credit) =
        row.ok_or_else(|| ApiError::not_found("Invoice"))?;
    let total = parse_poisha(&total).unwrap_or(0);
    let paid = parse_poisha(&paid).unwrap_or(0);
    let credit = parse_poisha(&credit).unwrap_or(0);
    let remaining = (total - paid - credit).max(0);
    Ok((total, paid, credit, remaining, status, number))
}

async fn apply_open_credit(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: Uuid,
    now: i64,
) -> Result<(), ApiError> {
    let (_, _, _, mut remaining, _, number) = invoice_balance(conn, invoice_id).await?;
    if remaining <= 0 {
        return Ok(());
    }
    let notes: Vec<(String, String, String)> = sqlx::query_as(
        r#"SELECT id, amount::text, currency FROM "CreditNote"
           WHERE "tenantId"::text = $1::text AND "appliedInvoiceId" IS NULL
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(tenant_id.to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (note_id, amount_text, currency) in notes {
        if remaining <= 0 {
            break;
        }
        let claimed: Option<(String,)> = sqlx::query_as(
            r#"UPDATE "CreditNote" SET "appliedInvoiceId" = $1
               WHERE id = $2 AND "appliedInvoiceId" IS NULL RETURNING id"#,
        )
        .bind(invoice_id.to_string())
        .bind(note_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if claimed.is_none() {
            continue;
        }
        let amount = parse_poisha(&amount_text).unwrap_or(0);
        if amount <= remaining {
            remaining -= amount;
        } else {
            insert_credit_note(
                conn,
                tenant_id,
                amount - remaining,
                &currency,
                &format!("Credit remainder from invoice {number}"),
                None,
                now,
            )
            .await?;
            remaining = 0;
        }
    }
    Ok(())
}

async fn next_invoice_number(conn: &mut PgConnection, now: i64) -> Result<String, ApiError> {
    let dt = time::OffsetDateTime::from_unix_timestamp(now.div_euclid(1000))
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    let prefix = format!("INV-{:02}{:02}-", dt.year() % 100, u8::from(dt.month()));
    let (ny, nm) = if dt.month() == time::Month::December {
        (dt.year() + 1, 1)
    } else {
        (dt.year(), u8::from(dt.month()) + 1)
    };
    let (count,): (i64,) = sqlx::query_as(
        r#"SELECT count(*) FROM "Invoice"
           WHERE "createdAt" >= $1::timestamp AND "createdAt" < $2::timestamp"#,
    )
    .bind(format!(
        "{:04}-{:02}-01T00:00:00.000",
        dt.year(),
        u8::from(dt.month())
    ))
    .bind(format!("{ny:04}-{nm:02}-01T00:00:00.000"))
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    // Counter-behind heal: seeded/imported numbers ahead of the
    // month count must not be re-minted (probe only covers 3).
    let max_seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(substring(number from '([0-9]+)$')::bigint), 0) \
         FROM \"Invoice\" WHERE number ~ ('^' || $1 || '[0-9]+$')",
    )
    .bind(&prefix)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let count = count.max(max_seq);
    for attempt in 0..3 {
        let candidate = format!("{prefix}{:04}", count + 1 + attempt);
        let existing: Option<(String,)> =
            sqlx::query_as(r#"SELECT id FROM "Invoice" WHERE number = $1 LIMIT 1"#)
                .bind(&candidate)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
        if existing.is_none() {
            return Ok(candidate);
        }
    }
    Ok(format!("{prefix}{:06}", now.rem_euclid(1_000_000)))
}

pub(super) struct MintLine {
    pub(super) description: String,
    pub(super) quantity: i64,
    pub(super) unit_price_poisha: i128,
}

/// Node mintInvoice. Returns merged invoice shape.
#[allow(clippy::too_many_arguments)]
pub(super) async fn mint_invoice(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    subscription_id: Option<Uuid>,
    lines: &[MintLine],
    discount_poisha: i128,
    metadata: &Value,
    period_start: Option<i64>,
    period_end: Option<i64>,
    tax_rate_text: &str,
    tax_inclusive: bool,
    now: i64,
    kind: &str,
    notes: Option<&str>,
) -> Result<Value, ApiError> {
    if lines.is_empty() {
        return Err(bad("An invoice needs at least one line"));
    }
    let mut subtotal: i128 = 0;
    for line in lines {
        if line.unit_price_poisha < 0 {
            return Err(bad("Line prices cannot be negative"));
        }
        subtotal += line.unit_price_poisha * i128::from(line.quantity.max(1));
    }
    let discount = discount_poisha.max(0);
    if discount > subtotal {
        return Err(bad("Discount cannot exceed the subtotal"));
    }
    let taxable = (subtotal - discount).max(0);
    let tax = tax_poisha(taxable, tax_rate_text, tax_inclusive);
    let total = subtotal - discount + tax;
    if total < 0 {
        return Err(bad("Invoice total cannot be negative"));
    }
    let number = next_invoice_number(conn, now).await?;
    let invoice_id = Uuid::new_v4();
    let sql = format!(
        r#"INSERT INTO "Invoice" AS i (id, "tenantId", "subscriptionId", number,
             status, subtotal, discount, tax, total, currency,
             "dueAt", "paidAt", "periodStart", "periodEnd", notes, kind,
             metadata, "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4,'OPEN'::"InvoiceStatus",$5::numeric,
             $6::numeric,$7::numeric,$8::numeric,'BDT',$9::timestamp,NULL,
             $10::timestamp,$11::timestamp,$14,$15::"InvoiceKind",
             $12::jsonb,$13::timestamp,$13::timestamp)
           RETURNING {} AS j"#,
        obj_json("i.", INVOICE_COLS)
    );
    let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(invoice_id.to_string())
        .bind(tenant_id.to_string())
        .bind(subscription_id.map(|v| v.to_string()))
        .bind(&number)
        .bind(fmt_poisha(subtotal))
        .bind(fmt_poisha(discount))
        .bind(fmt_poisha(tax))
        .bind(fmt_poisha(total))
        .bind(wall_ms(now + 7 * DAY_MS))
        .bind(period_start.map(wall_ms))
        .bind(period_end.map(wall_ms))
        .bind(metadata.to_string())
        .bind(wall_ms(now))
        .bind(notes)
        .bind(kind)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut invoice = row.0;
    let mut line_rows: Vec<Value> = Vec::new();
    for line in lines {
        let quantity = line.quantity.max(1);
        let sql = format!(
            r#"INSERT INTO "InvoiceLine" AS l (id, "invoiceId", description,
                 quantity, "unitPrice", amount)
               VALUES ($1,$2,$3,$4,$5::numeric,$6::numeric)
               RETURNING {} AS j"#,
            obj_json("l.", INVOICE_LINE_COLS)
        );
        let inserted: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(Uuid::new_v4().to_string())
            .bind(invoice_id.to_string())
            .bind(line.description.trim())
            .bind(quantity)
            .bind(fmt_poisha(line.unit_price_poisha))
            .bind(fmt_poisha(line.unit_price_poisha * i128::from(quantity)))
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        line_rows.push(inserted.0);
    }
    if total > 0 {
        apply_open_credit(conn, tenant_id, invoice_id, now).await?;
    }
    // settleInvoice: OPEN + remaining 0 -> PAID.
    let (total_p, paid_p, credit_p, remaining_p, status, _) =
        invoice_balance(conn, invoice_id).await?;
    let mut status = status;
    if status == "OPEN" && remaining_p <= 0 {
        let updated: Option<(String,)> = sqlx::query_as(
            r#"UPDATE "Invoice" SET status = 'PAID'::"InvoiceStatus",
                 "paidAt" = $2::timestamp, "updatedAt" = $2::timestamp
               WHERE id = $1 AND status = 'OPEN'::"InvoiceStatus" RETURNING id"#,
        )
        .bind(invoice_id.to_string())
        .bind(wall_ms(now))
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if updated.is_some() {
            status = "PAID".to_string();
        }
    }
    if let Some(obj) = invoice.as_object_mut() {
        obj.insert("lines".into(), Value::Array(line_rows));
        obj.insert("paidAmount".into(), poisha_number(paid_p));
        obj.insert("creditAmount".into(), poisha_number(credit_p));
        obj.insert("remaining".into(), poisha_number(remaining_p));
        obj.insert("status".into(), json!(status));
        obj.insert("total".into(), poisha_number(total_p));
    }
    Ok(invoice)
}

/// Node Number(decimalText) display value.
pub(super) fn poisha_number(poisha: i128) -> Value {
    let text = fmt_poisha(poisha);
    text.parse::<f64>()
        .ok()
        .and_then(serde_json::Number::from_f64)
        .map_or(Value::Null, Value::Number)
}
