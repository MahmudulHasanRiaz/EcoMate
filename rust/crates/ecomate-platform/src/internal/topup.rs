//! Top-up creation whole-op (wave 22): invoice + open credit +
//! settle + immediate lot credit when PAID. Node email/sms
//! balance money createTopUpRow/creditTopUpRow (main). Money
//! integer poisha; PENDING claim makes credit exactly-once.

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use time::OffsetDateTime;

use super::balances_repo::{Kind, bad, not_found, settings};
use super::paid::{fetch_row, fmt_poisha, insert_credit_note, parse_poisha, s};
use super::validate::BalanceSettings;
use crate::error::ApiError;
use crate::rowjson::{db_err, new_id, wall_now};
use ecomate_core::error::HttpError;

async fn next_invoice_number(conn: &mut PgConnection) -> Result<String, ApiError> {
    let now = OffsetDateTime::now_utc();
    let prefix = format!("INV-{:02}{:02}-", now.year() % 100, u8::from(now.month()));
    // Same per-month advisory lock as subscriptions invoice create.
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
    let row = fetch_row(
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
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let count: i64 = row.get::<String, _>("count").parse().unwrap_or(0);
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
    Ok(format!(
        "{prefix}{:06}",
        (now.unix_timestamp_nanos() / 1_000_000) % 1_000_000
    ))
}

async fn invoice_remaining(conn: &mut PgConnection, invoice_id: &str) -> Result<i128, ApiError> {
    let row = fetch_row(
        conn,
        "SELECT i.total::text AS total, \
         COALESCE((SELECT sum(amount) FROM \"Payment\" WHERE \"invoiceId\" = i.id), 0)::text AS paid, \
         COALESCE((SELECT sum(amount) FROM \"CreditNote\" \
           WHERE \"appliedInvoiceId\" = i.id), 0)::text AS credit \
         FROM \"Invoice\" i WHERE i.id = $1 LIMIT 1",
        &vec![s(invoice_id)],
    )
    .await?
    .ok_or_else(|| not_found("Invoice not found"))?;
    Ok((parse_poisha(&row.get::<String, _>("total"))
        - parse_poisha(&row.get::<String, _>("paid"))
        - parse_poisha(&row.get::<String, _>("credit")))
    .max(0))
}

/// Open credit: oldest first, conditional claim, split excess.
async fn apply_open_credit(
    conn: &mut PgConnection,
    tenant_id: &str,
    invoice_id: &str,
    number: &str,
) -> Result<(), ApiError> {
    let mut remaining = invoice_remaining(conn, invoice_id).await?;
    if remaining <= 0 {
        return Ok(());
    }
    let notes = sqlx::query(
        "SELECT id, amount::text AS amount, currency FROM \"CreditNote\" \
         WHERE \"tenantId\"::text = $1::text AND \"appliedInvoiceId\" IS NULL \
         ORDER BY \"createdAt\" ASC, id ASC",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for note in notes {
        if remaining <= 0 {
            break;
        }
        let note_id: String = note.get("id");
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
        let amount = parse_poisha(&note.get::<String, _>("amount"));
        if amount > remaining {
            insert_credit_note(
                conn,
                tenant_id,
                amount - remaining,
                &note.get::<String, _>("currency"),
                &format!("Credit remainder from invoice {number}"),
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

fn compute_expires(
    settings: &BalanceSettings,
    period_end: Option<OffsetDateTime>,
) -> Option<String> {
    let now = OffsetDateTime::now_utc();
    match settings.expiry_mode.as_str() {
        "FIXED_DAYS" => Some(super::paid::wall_text(
            now + time::Duration::days(settings.expiry_days.max(1)),
        )),
        "END_OF_PERIOD" => Some(super::paid::wall_text(
            period_end
                .filter(|e| *e > now)
                .unwrap_or(now + time::Duration::days(30)),
        )),
        _ => None,
    }
}

/// Credit a PAID top-up exactly once (PENDING claim), lot +
/// cache + ledger in this tx.
async fn credit_topup(
    conn: &mut PgConnection,
    kind: Kind,
    invoice_id: &str,
    number: &str,
    settings: &BalanceSettings,
) -> Result<(), ApiError> {
    let sql = format!(
        "SELECT id, \"tenantId\"::text AS \"tenantId\", \"{}\"::bigint AS granted, status::text AS status \
         FROM \"{}\" WHERE \"invoiceId\" = $1 LIMIT 1",
        kind.granted_col(),
        kind.topup_table()
    );
    let Some(topup) = fetch_row(conn, &sql, &vec![s(invoice_id)]).await? else {
        return Ok(());
    };
    if topup.get::<String, _>("status") != "PENDING" {
        return Ok(());
    }
    let topup_id: String = topup.get("id");
    let tenant_id: String = topup.get("tenantId");
    let granted: i64 = topup.get("granted");
    let claim_sql = format!(
        "UPDATE \"{}\" SET status = 'PAID'::\"{}\", \"paidAt\" = $1::timestamp \
         WHERE id = $2 AND status = 'PENDING'::\"{}\" RETURNING id",
        kind.topup_table(),
        kind.topup_status(),
        kind.topup_status()
    );
    if fetch_row(conn, &claim_sql, &vec![s(&wall_now()), s(&topup_id)])
        .await?
        .is_none()
    {
        return Ok(());
    }
    let period = fetch_row(
        conn,
        "SELECT to_char(\"currentPeriodEnd\" AT TIME ZONE 'UTC',\
         'YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS pe FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &vec![s(&tenant_id)],
    )
    .await?;
    let expires = compute_expires(
        settings,
        period.and_then(|r| super::paid::parse_wall(r.get::<Option<String>, _>("pe"))),
    );
    // Ensure account, insert lot, credit cache, ledger GRANT.
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"{}\" (\"tenantId\", \"balanceCached\", \"freeGrantClaimed\", \
         \"lowBalanceNotifiedAt\", \"updatedAt\") VALUES ($1::uuid, 0, false, NULL, $2::timestamp) \
         ON CONFLICT (\"tenantId\") DO NOTHING",
        kind.account_table()
    )))
    .bind(&tenant_id)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let lot_id = new_id();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"source\", \"{}\", \"{}\", \"expiresAt\", \
         \"topUpId\", \"createdAt\") VALUES ($1, $2::uuid, 'TOPUP'::\"{}\", $3::int, $3::int, \
         $4::timestamp, $5, $6::timestamp)",
        kind.lot_table(),
        kind.total_col(),
        kind.remaining_col(),
        kind.lot_source()
    )))
    .bind(&lot_id)
    .bind(&tenant_id)
    .bind(granted.to_string())
    .bind(expires.as_deref())
    .bind(&topup_id)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let cache = fetch_row(
        conn,
        &format!(
            "UPDATE \"{}\" SET \"balanceCached\" = \"balanceCached\" + $1::int, \
             \"lowBalanceNotifiedAt\" = CASE WHEN \"balanceCached\" + $1::int >= $3::int \
             THEN NULL ELSE \"lowBalanceNotifiedAt\" END, \"updatedAt\" = $2::timestamp \
             WHERE \"tenantId\"::text = $4::text RETURNING \"balanceCached\"::bigint AS balance",
            kind.account_table()
        ),
        &vec![
            s(&granted.to_string()),
            s(&wall_now()),
            s(&settings.low_balance_threshold.to_string()),
            s(&tenant_id),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let balance_after: i64 = cache.get("balance");
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"lotId\", \"kind\", \"delta\", \
         \"balanceAfter\", \"reference\", \"note\", \"createdAt\") VALUES \
         ($1, $2::uuid, $3, 'GRANT'::\"{}\", $4::int, $5::int, $6, NULL, $7::timestamp)",
        kind.ledger_table(),
        kind.ledger_kind()
    )))
    .bind(new_id())
    .bind(&tenant_id)
    .bind(&lot_id)
    .bind(granted.to_string())
    .bind(balance_after.to_string())
    .bind(number)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Credit a PAID TOPUP invoice's email/SMS lot, whichever kind
/// the invoice carries (the other kind's lookup no-ops). Called
/// from both paid_effects copies on every PAID settle path
/// (proof approve, credit note, coupon/offer, zero-total
/// create): the PENDING claim inside credit_topup makes the
/// grant exactly-once, so re-entry after an earlier credit is a
/// no-op and a TOPUP invoice settled outside create_topup still
/// grants its units.
pub(crate) async fn credit_paid_topup(
    conn: &mut PgConnection,
    invoice_id: &str,
    number: &str,
) -> Result<(), ApiError> {
    for kind in [Kind::Email, Kind::Sms] {
        let cfg = settings(conn, kind).await?;
        credit_topup(conn, kind, invoice_id, number, &cfg).await?;
    }
    Ok(())
}

/// Top-up creation whole-op. amount_poisha exact from DTO number.
pub async fn create_topup(
    conn: &mut PgConnection,
    kind: Kind,
    tenant_id: &str,
    amount_poisha: i128,
) -> Result<Value, ApiError> {
    let tenant = fetch_row(
        conn,
        "SELECT status::text AS status, \
         to_char(\"currentPeriodEnd\" AT TIME ZONE 'UTC',\
         'YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS pe \
         FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?
    .ok_or_else(|| not_found("Tenant not found"))?;
    let status: String = tenant.get("status");
    if status == "DELETED" || status == "CANCELLED" {
        return Err(bad(
            "Cannot create a top-up for a deleted or cancelled tenant",
        ));
    }
    let settings = settings(conn, kind).await?;
    if !settings.rate_configured() {
        return Err(bad(format!(
            "SaaS {} rate is not configured — set the rate before creating a top-up",
            if kind == Kind::Email { "SMTP" } else { "SMS" }
        )));
    }
    if amount_poisha <= 0 {
        return Err(bad("amountBDT must be a positive number"));
    }
    let granted = settings.units_for_amount(amount_poisha);
    if granted < 1 {
        return Err(bad(format!(
            "Minimum top-up is ৳{} (the price of 1 {})",
            settings.minimum_text(),
            kind.unit_word()
        )));
    }
    let period_end = super::paid::parse_wall(tenant.get::<Option<String>, _>("pe"));
    let preview_expires = compute_expires(&settings, period_end);
    let number = next_invoice_number(conn).await?;
    let invoice_id = new_id();
    let now = OffsetDateTime::now_utc();
    let due = super::paid::wall_text(now + time::Duration::days(7));
    let amount_text = fmt_poisha(amount_poisha);
    let notes = match kind {
        Kind::Email => "Non-refundable — unused emails are not refunded.",
        Kind::Sms => "Non-refundable — unused SMS are not refunded.",
    };
    sqlx::query(
        "INSERT INTO \"Invoice\" (\"id\", \"tenantId\", \"subscriptionId\", \"number\", \
         \"status\", \"subtotal\", \"discount\", \"tax\", \"total\", \"currency\", \"dueAt\", \
         \"paidAt\", \"periodStart\", \"periodEnd\", \"notes\", \"kind\", \"metadata\", \
         \"createdAt\", \"updatedAt\") VALUES ($1, $2::uuid, NULL, $3, \
         'OPEN'::\"InvoiceStatus\", $4::numeric, 0, 0, $4::numeric, 'BDT', \
         $5::timestamp, NULL, NULL, NULL, $6, 'MANUAL'::\"InvoiceKind\", '{}'::jsonb, \
         $7::timestamp, $7::timestamp)",
    )
    .bind(&invoice_id)
    .bind(tenant_id)
    .bind(&number)
    .bind(&amount_text)
    .bind(&due)
    .bind(notes)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let description = match kind {
        Kind::Email => format!("Email top-up — {} emails", group_thousands(granted)),
        Kind::Sms => format!("Sms top-up — {} SMS", group_thousands(granted)),
    };
    sqlx::query(
        "INSERT INTO \"InvoiceLine\" (\"id\", \"invoiceId\", \"description\", \"quantity\", \
         \"unitPrice\", \"amount\") VALUES ($1, $2, $3, 1, $4::numeric, $4::numeric)",
    )
    .bind(new_id())
    .bind(&invoice_id)
    .bind(&description)
    .bind(&amount_text)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if amount_poisha > 0 {
        apply_open_credit(conn, tenant_id, &invoice_id, &number).await?;
    }
    let mut invoice_status = "OPEN";
    if invoice_remaining(conn, &invoice_id).await? <= 0 {
        let settled = fetch_row(
            conn,
            "UPDATE \"Invoice\" SET status = 'PAID'::\"InvoiceStatus\", \
             \"paidAt\" = $1::timestamp, \"updatedAt\" = $1::timestamp \
             WHERE id = $2 AND status = 'OPEN'::\"InvoiceStatus\" RETURNING id",
            &vec![s(&wall_now()), s(&invoice_id)],
        )
        .await?;
        if settled.is_some() {
            invoice_status = "PAID";
        }
    }
    if kind == Kind::Email {
        // Node email path writes billing.invoice.create in-tx.
        let after = json!({
            "number": number,
            "total": super::paid::num_poisha(amount_poisha),
            "status": invoice_status,
            "kind": "MANUAL",
        });
        sqlx::query(
            "INSERT INTO \"AuditLog\" (\"id\", \"actorType\", \"actorId\", \"tenantId\", \
             \"action\", \"entity\", \"entityId\", \"before\", \"after\", \"ip\", \"userAgent\") \
             VALUES ($1, 'SYSTEM'::\"AuditActorType\", NULL, $2::uuid, \
             'billing.invoice.create', 'Invoice', $3, NULL, $4::jsonb, NULL, NULL)",
        )
        .bind(new_id())
        .bind(tenant_id)
        .bind(&invoice_id)
        .bind(after.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let topup_id = new_id();
    let snapshot = json!({"unit": settings.unit, "pricePerUnit": settings.price_per_unit});
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"{}\" (\"id\", \"tenantId\", \"invoiceId\", \"amountBDT\", \"{}\", \
         \"rateSnapshot\", \"status\", \"createdAt\", \"paidAt\") VALUES \
         ($1, $2::uuid, $3, $4::numeric, $5::int, $6::jsonb, 'PENDING'::\"{}\", \
         $7::timestamp, NULL)",
        kind.topup_table(),
        kind.granted_col(),
        kind.topup_status()
    )))
    .bind(&topup_id)
    .bind(tenant_id)
    .bind(&invoice_id)
    .bind(&amount_text)
    .bind(granted.to_string())
    .bind(snapshot.to_string())
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        "UPDATE \"Invoice\" SET kind = 'TOPUP'::\"InvoiceKind\", \
         \"updatedAt\" = $1::timestamp WHERE id = $2",
    )
    .bind(wall_now())
    .bind(&invoice_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if invoice_status == "PAID" {
        credit_topup(conn, kind, &invoice_id, &number, &settings).await?;
    }
    let granted_key = kind.granted_col();
    Ok(json!({
        "topUpId": topup_id,
        "invoiceId": invoice_id,
        "invoiceNumber": number,
        granted_key: granted,
        "expiresAt": preview_expires.map(|w| format!("{w}Z")),
    }))
}

/// en-US thousands grouping (Node toLocaleString parity).
fn group_thousands(n: i64) -> String {
    let digits = n.abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if n < 0 { format!("-{out}") } else { out }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn grouping() {
        assert_eq!(group_thousands(1000), "1,000");
        assert_eq!(group_thousands(1234567), "1,234,567");
        assert_eq!(group_thousands(42), "42");
    }
}
