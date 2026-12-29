//! Invoice create + PDF data (wave 18). Node evidence:
//! `billing.money.drizzle.ts` createInvoiceRow /
//! createDepositInvoiceSql / nextInvoiceNumberSql /
//! applyOpenCreditSql + `billing.service.ts` invoicePdf +
//! settings tax/branding PlatformSetting rows. Money is
//! integer poisha end to end; tax percent is an exact decimal
//! rational, HALF_UP once. One platform tx per operation
//! (state.write); numbering serialised by the same per-month
//! advisory xact lock Node takes. Platform tenantId binds
//! `$n::uuid` (uuid column).

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use time::OffsetDateTime;

use super::pdf;
use super::repo;
use super::repo_money::{
    bad, fetch_json_row, fetch_row, fmt_poisha, insert_credit_note, invoice_balance,
    invoice_effect, not_found, num_poisha, paid_effects, parse_poisha, s, settle_invoice,
    wall_text,
};
use crate::error::ApiError;
use crate::rowjson::{Col, Kind, db_err, new_id, obj_json, wall_now};

use Kind::{D, M, V};

pub(super) const INVOICE: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("subscriptionId", V),
    ("number", V),
    ("status", V),
    ("subtotal", M),
    ("discount", M),
    ("tax", M),
    ("total", M),
    ("currency", V),
    ("dueAt", D),
    ("paidAt", D),
    ("periodStart", D),
    ("periodEnd", D),
    ("notes", V),
    ("kind", V),
    ("metadata", V),
    ("createdAt", D),
    ("updatedAt", D),
];
pub(super) const INVOICE_LINE: &[Col] = &[
    ("id", V),
    ("invoiceId", V),
    ("description", V),
    ("quantity", V),
    ("unitPrice", M),
    ("amount", M),
];
pub(super) const COUPON: &[Col] = &[
    ("id", V),
    ("code", V),
    ("type", V),
    ("value", M),
    ("duration", V),
    ("durationMonths", V),
    ("planIds", V),
    ("maxRedemptions", V),
    ("redeemedCount", V),
    ("expiresAt", D),
    ("isActive", V),
    ("createdAt", D),
    ("updatedAt", D),
];

/// Tax snapshot (SettingsService.getTax): stored `tax` setting,
/// defaults rate 0 / not inclusive. Rate kept as exact decimal
/// text from the JSON number (Node asNumber: non-number -> 0).
pub(super) async fn tax_settings(conn: &mut PgConnection) -> Result<(String, bool), ApiError> {
    let stored = crate::settings::repo::setting_value(conn, "tax").await?;
    let rate = stored
        .get("ratePercent")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .map(|_| stored["ratePercent"].to_string())
        .unwrap_or_else(|| "0".to_string());
    let inclusive = stored.get("inclusive").and_then(Value::as_bool) == Some(true);
    Ok((rate, inclusive))
}

/// HALF_UP(taxable_poisha * rate_percent / 100), exact rational.
/// Inclusive tax is 0 (Node: tax already inside the subtotal).
pub(super) fn tax_poisha(taxable: i128, rate_text: &str, inclusive: bool) -> i128 {
    if inclusive || taxable <= 0 {
        return 0;
    }
    let (num, scale) = decimal_rational(rate_text);
    if num <= 0 {
        return 0;
    }
    let denom = 100i128 * 10i128.pow(scale);
    (taxable * num * 2 + denom) / (denom * 2)
}

/// Exact (numerator, decimal scale) for a plain decimal text;
/// exponent forms (JSON shortest repr of tiny/huge rates) fall
/// back through f64 formatting at 10dp — settings rates are
/// operator-entered 0..=100, plain in practice.
fn decimal_rational(text: &str) -> (i128, u32) {
    let t = text.trim();
    let plain = if t.contains(['e', 'E']) {
        t.parse::<f64>()
            .map(|v| format!("{v:.10}"))
            .unwrap_or_else(|_| "0".to_string())
    } else {
        t.to_string()
    };
    let (neg, rest) = match plain.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, plain.strip_prefix('+').unwrap_or(&plain)),
    };
    let (whole, frac) = match rest.split_once('.') {
        Some((w, f)) => (w, f.trim_end_matches('0')),
        None => (rest, ""),
    };
    let digits = format!("{whole}{frac}");
    let num: i128 = digits.parse().unwrap_or(0);
    (if neg { -num } else { num }, frac.len() as u32)
}

/// Node nextInvoiceNumberSql: per-month advisory lock, count of
/// the month's invoices + candidate probe (3), epoch fallback.
/// Prefix/month bounds in UTC (Node local getters; server TZ
/// is UTC in production — named assumption).
pub(super) async fn next_invoice_number(conn: &mut PgConnection) -> Result<String, ApiError> {
    let now = OffsetDateTime::now_utc();
    let prefix = format!("INV-{:02}{:02}-", now.year() % 100, u8::from(now.month()));
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("billing-invoice-number:{prefix}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let (ny, nm) = if now.month() == time::Month::December {
        (now.year() + 1, 1)
    } else {
        (now.year(), u8::from(now.month()) + 1)
    };
    let count_row = fetch_row(
        conn,
        "SELECT count(*)::text AS count FROM \"Invoice\" \
         WHERE \"createdAt\" >= $1::timestamp AND \"createdAt\" < $2::timestamp",
        &vec![
            s(&format!(
                "{:04}-{:02}-01T00:00:00.000",
                now.year(),
                u8::from(now.month())
            )),
            s(&format!("{ny:04}-{nm:02}-01T00:00:00.000")),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(ecomate_core::error::HttpError::internal()))?;
    let count: i64 = count_row.get::<String, _>("count").parse().unwrap_or(0);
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
        let existing = fetch_row(
            conn,
            "SELECT id FROM \"Invoice\" WHERE number = $1 LIMIT 1",
            &vec![s(&candidate)],
        )
        .await?;
        if existing.is_none() {
            return Ok(candidate);
        }
    }
    let millis = now.unix_timestamp_nanos() / 1_000_000;
    Ok(format!("{prefix}{:06}", millis % 1_000_000))
}

/// Node applyOpenCreditSql: oldest open notes first, conditional
/// claim per note, over-application split back as a new open
/// note so no credit is lost.
pub(super) async fn apply_open_credit(
    conn: &mut PgConnection,
    tenant_id: &str,
    invoice_id: &str,
    invoice_number: &str,
) -> Result<(), ApiError> {
    let (_, _, _, mut remaining) = invoice_balance(conn, invoice_id).await?;
    if remaining <= 0 {
        return Ok(());
    }
    let q = sqlx::query(
        "SELECT id, amount::text AS amount, currency FROM \"CreditNote\" \
         WHERE \"tenantId\"::text = $1::text AND \"appliedInvoiceId\" IS NULL \
         ORDER BY \"createdAt\" ASC, id ASC",
    )
    .bind(tenant_id);
    let notes = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    for note in notes {
        if remaining <= 0 {
            break;
        }
        let note_id: String = note.get("id");
        let amount = parse_poisha(&note.get::<String, _>("amount"));
        let currency: String = note.get("currency");
        let claimed = fetch_row(
            conn,
            "UPDATE \"CreditNote\" SET \"appliedInvoiceId\" = $1 \
             WHERE id = $2 AND \"appliedInvoiceId\" IS NULL RETURNING id",
            &vec![s(invoice_id), s(&note_id)],
        )
        .await?;
        if claimed.is_none() {
            continue;
        }
        if amount > remaining {
            insert_credit_note(
                conn,
                tenant_id,
                amount - remaining,
                &currency,
                &format!("Credit remainder from invoice {invoice_number}"),
                None,
            )
            .await?;
            remaining = 0;
        } else {
            remaining -= amount;
        }
    }
    Ok(())
}

/// One invoice line (description already trimmed).
pub(super) struct Line {
    pub description: String,
    pub quantity: i64,
    pub unit_poisha: i128,
}

/// Core create shared by the operator route and the trusted
/// deposit invoice: totals exact, numbering, invoice + lines,
/// open-credit spend, settle. Returns the Node merged shape
/// ({...invoice, lines, paidAmount, creditAmount, remaining,
/// status, total:Number}) plus (id, status).
#[allow(clippy::too_many_arguments)]
pub(super) async fn create_invoice_core(
    conn: &mut PgConnection,
    tenant_id: &str,
    subscription_id: Option<&str>,
    lines: &[Line],
    discount_poisha: i128,
    rate_text: &str,
    inclusive: bool,
    due_wall: Option<String>,
    period_start: Option<String>,
    period_end: Option<String>,
    notes: Option<&str>,
    metadata: &Value,
) -> Result<(Value, String, String), ApiError> {
    let subtotal: i128 = lines
        .iter()
        .map(|l| l.unit_poisha * l.quantity as i128)
        .sum();
    let discount = discount_poisha.max(0);
    if discount > subtotal {
        return Err(bad("Discount cannot exceed the subtotal"));
    }
    let taxable = (subtotal - discount).max(0);
    let tax = tax_poisha(taxable, rate_text, inclusive);
    let total = subtotal - discount + tax;
    if total < 0 {
        return Err(bad("Invoice total cannot be negative"));
    }
    let number = next_invoice_number(conn).await?;
    let invoice_id = new_id();
    let now = OffsetDateTime::now_utc();
    let due = due_wall.unwrap_or_else(|| wall_text(now + time::Duration::days(7)));
    let sql = format!(
        "INSERT INTO \"Invoice\" (\"id\",\"tenantId\",\"subscriptionId\",\"number\",\"status\",\
         \"subtotal\",\"discount\",\"tax\",\"total\",\"currency\",\"dueAt\",\"paidAt\",\
         \"periodStart\",\"periodEnd\",\"notes\",\"kind\",\"metadata\",\"createdAt\",\"updatedAt\") \
         VALUES ($1,$2::uuid,$3,$4,'OPEN'::\"InvoiceStatus\",$5::numeric,$6::numeric,\
         $7::numeric,$8::numeric,'BDT',$9::timestamp,NULL,$10::timestamp,$11::timestamp,\
         $12,'MANUAL'::\"InvoiceKind\",$13::jsonb,$14::timestamp,$14::timestamp) \
         RETURNING {} AS j",
        obj_json("", INVOICE)
    );
    let mut invoice = fetch_json_row(
        conn,
        &sql,
        &vec![
            s(&invoice_id),
            s(tenant_id),
            subscription_id.map(str::to_string),
            s(&number),
            s(&fmt_poisha(subtotal)),
            s(&fmt_poisha(discount)),
            s(&fmt_poisha(tax)),
            s(&fmt_poisha(total)),
            s(&due),
            period_start,
            period_end,
            notes.map(str::to_string),
            s(&metadata.to_string()),
            s(&wall_now()),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(ecomate_core::error::HttpError::internal()))?;
    let mut line_rows: Vec<Value> = Vec::new();
    for line in lines {
        let sql = format!(
            "INSERT INTO \"InvoiceLine\" (\"id\",\"invoiceId\",\"description\",\"quantity\",\
             \"unitPrice\",\"amount\") VALUES ($1,$2,$3,$4::int,$5::numeric,$6::numeric) \
             RETURNING {} AS j",
            obj_json("", INVOICE_LINE)
        );
        let row = fetch_json_row(
            conn,
            &sql,
            &vec![
                s(&new_id()),
                s(&invoice_id),
                s(&line.description),
                s(&line.quantity.to_string()),
                s(&fmt_poisha(line.unit_poisha)),
                s(&fmt_poisha(line.unit_poisha * line.quantity as i128)),
            ],
        )
        .await?
        .ok_or_else(|| ApiError(ecomate_core::error::HttpError::internal()))?;
        line_rows.push(row);
    }
    if total > 0 {
        apply_open_credit(conn, tenant_id, &invoice_id, &number).await?;
    }
    let (status, _transitioned, total_p, paid, credit) = settle_invoice(conn, &invoice_id).await?;
    let remaining = (total_p - paid - credit).max(0);
    if let Some(obj) = invoice.as_object_mut() {
        obj.insert("lines".into(), Value::Array(line_rows));
        obj.insert("paidAmount".into(), num_poisha(paid));
        obj.insert("creditAmount".into(), num_poisha(credit));
        obj.insert("remaining".into(), num_poisha(remaining));
        obj.insert("status".into(), json!(status));
        obj.insert("total".into(), num_poisha(total_p));
    }
    Ok((invoice, invoice_id, status))
}

/// POST /api/billing/invoices — Node createInvoiceRow. Paid at
/// creation (zero total / open credit covers it) runs the same
/// paid effects as a payment; post-commit mail/refresh legs
/// are not ported (wave-14 precedent, named in coverage).
#[allow(clippy::too_many_arguments)]
pub async fn create_invoice(
    conn: &mut PgConnection,
    tenant_id: &str,
    subscription_id: Option<&str>,
    lines: Vec<Line>,
    discount_poisha: i128,
    tax_rate_text: Option<String>,
    due_wall: Option<String>,
    period_start: Option<String>,
    period_end: Option<String>,
    notes: Option<String>,
) -> Result<Value, ApiError> {
    if lines.is_empty() {
        return Err(bad("An invoice needs at least one line"));
    }
    let tenant = fetch_row(
        conn,
        "SELECT id FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(not_found("Tenant not found"));
    }
    if lines.iter().any(|l| l.unit_poisha < 0) {
        return Err(bad("Line prices cannot be negative"));
    }
    let (settings_rate, inclusive) = tax_settings(conn).await?;
    let rate = tax_rate_text.unwrap_or(settings_rate);
    let (invoice, invoice_id, status) = create_invoice_core(
        conn,
        tenant_id,
        subscription_id,
        &lines,
        discount_poisha,
        &rate,
        inclusive,
        due_wall,
        period_start,
        period_end,
        notes.as_deref(),
        &json!({}),
    )
    .await?;
    if status == "PAID"
        && let Some(effect) = invoice_effect(conn, &invoice_id, false).await?
    {
        paid_effects(conn, &effect, true).await?;
    }
    Ok(invoice)
}

fn money_str(v: &Value) -> String {
    fmt_poisha(parse_poisha(v.as_str().unwrap_or("0")))
}

fn date_str(v: &Value) -> String {
    v.as_str().unwrap_or("-").chars().take(10).collect()
}

/// GET /api/billing/invoices/{id}/pdf — Node invoicePdf data
/// (detail + branding) rendered as real PDF bytes here.
/// Returns (filename, bytes); None = invoice not found.
pub async fn invoice_pdf(
    conn: &mut PgConnection,
    id: &str,
) -> Result<Option<(String, Vec<u8>)>, ApiError> {
    let Some(detail) = repo::invoice_detail(conn, id).await? else {
        return Ok(None);
    };
    let branding = crate::settings::repo::setting_value(conn, "branding").await?;
    let platform = branding
        .get("platformName")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .unwrap_or("EcoMate");
    let support = branding
        .get("supportEmail")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .unwrap_or("");
    let tenant = &detail["tenant"];
    let currency = detail["currency"].as_str().unwrap_or("BDT");
    let mut lines: Vec<String> = vec![
        platform.to_string(),
        format!(
            "Invoice {} ({})",
            detail["number"].as_str().unwrap_or_default(),
            detail["status"].as_str().unwrap_or_default()
        ),
        format!(
            "Tenant: {} ({})",
            tenant["name"].as_str().unwrap_or_default(),
            tenant["slug"].as_str().unwrap_or_default()
        ),
    ];
    if let Some(email) = tenant["ownerEmail"].as_str().filter(|e| !e.is_empty()) {
        lines.push(format!("Owner: {email}"));
    }
    lines.push(format!("Issued: {}", date_str(&detail["createdAt"])));
    lines.push(format!("Due: {}", date_str(&detail["dueAt"])));
    if !detail["periodStart"].is_null() || !detail["periodEnd"].is_null() {
        lines.push(format!(
            "Period: {} to {}",
            date_str(&detail["periodStart"]),
            date_str(&detail["periodEnd"])
        ));
    }
    lines.push(String::new());
    if let Some(rows) = detail["lines"].as_array() {
        for line in rows {
            lines.push(format!(
                "{} x {} @ {} = {} {}",
                line["description"].as_str().unwrap_or_default(),
                line["quantity"],
                money_str(&line["unitPrice"]),
                money_str(&line["amount"]),
                currency
            ));
        }
    }
    lines.push(String::new());
    lines.push(format!(
        "Subtotal: {} {currency}",
        money_str(&detail["subtotal"])
    ));
    lines.push(format!(
        "Discount: {} {currency}",
        money_str(&detail["discount"])
    ));
    lines.push(format!("Tax: {} {currency}", money_str(&detail["tax"])));
    lines.push(format!("Total: {} {currency}", money_str(&detail["total"])));
    let mut paid: i128 = 0;
    if let Some(rows) = detail["payments"].as_array() {
        for payment in rows {
            paid += parse_poisha(payment["amount"].as_str().unwrap_or("0"));
            lines.push(format!(
                "Payment {} {currency} on {}{}",
                money_str(&payment["amount"]),
                date_str(&payment["receivedAt"]),
                payment["reference"]
                    .as_str()
                    .map(|r| format!(" (ref {r})"))
                    .unwrap_or_default()
            ));
        }
    }
    let credit: i128 = detail["creditNotes"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .map(|c| parse_poisha(c["amount"].as_str().unwrap_or("0")))
                .sum()
        })
        .unwrap_or(0);
    if credit > 0 {
        lines.push(format!("Credit applied: {} {currency}", fmt_poisha(credit)));
    }
    let remaining = (parse_poisha(detail["total"].as_str().unwrap_or("0")) - paid - credit).max(0);
    lines.push(format!("Remaining: {} {currency}", fmt_poisha(remaining)));
    lines.push(String::new());
    lines.push(format!("Support: {support}"));
    let filename = format!(
        "invoice-{}.pdf",
        detail["number"].as_str().unwrap_or_default()
    );
    Ok(Some((filename, pdf::render(&lines))))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn tax_exact_half_up() {
        // 15% of 100.10 = 15.015 -> 1502 poisha (HALF_UP once).
        assert_eq!(tax_poisha(10010, "15", false), 1502);
        assert_eq!(tax_poisha(10010, "15", true), 0);
        assert_eq!(tax_poisha(0, "15", false), 0);
        // 7.5% of 4.27 = 0.32025 -> 32 poisha.
        assert_eq!(tax_poisha(427, "7.5", false), 32);
        // 0.125% of 1000.00 = 1.25 exactly.
        assert_eq!(tax_poisha(100000, "0.125", false), 125);
        assert_eq!(decimal_rational("12.50"), (125, 1));
        assert_eq!(decimal_rational("-3"), (-3, 0));
    }

    #[test]
    fn totals_arithmetic() {
        // 2 x 499.99 + 1 x 0.01 = 999.99; discount 99.99;
        // taxable 900.00; 10% tax 90.00; total 990.00.
        let subtotal = 49999 * 2 + 1;
        assert_eq!(subtotal, 99999);
        assert_eq!(tax_poisha(subtotal - 9999, "10", false), 9000);
        assert_eq!(subtotal - 9999 + 9000, 99000);
    }
}
