//! Internal billing legs (wave 22): tenant coupon redemption,
//! proof submission, invoice PDF. Node: offers.service
//! applyToInvoice (billing.money whole-op), billing.writes
//! submitProofRow, billing.service invoicePdf (main). Pattern
//! copied from subscriptions repo_offers/repo_invoice (private).
//! TOPUP-invoice coupon = named conditional 501 (wave-18
//! precedent: email/SMS credit legs), checked before any claim.

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

use super::paid::{
    fetch_json_row, fetch_row, fmt_poisha, invoice_effect, num_poisha, paid_effects, parse_poisha,
    s, settle_invoice,
};
use super::pdf;
use crate::error::ApiError;
use crate::rowjson::{Col, Kind, db_err, new_id, obj_json, wall_now};
use ecomate_core::error::HttpError;

use Kind::{D, M, V};

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
fn not_found(m: &str) -> ApiError {
    ApiError(HttpError::not_found(m.to_string()))
}
fn conflict(m: &str) -> ApiError {
    ApiError(HttpError::conflict(m.to_string()))
}

const INVOICE: &[Col] = &[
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
const COUPON: &[Col] = &[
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
const PROOF: &[Col] = &[
    ("id", V),
    ("invoiceId", V),
    ("tenantId", V),
    ("methodId", V),
    ("amount", M),
    ("transactionId", V),
    ("senderNumber", V),
    ("screenshotUrl", V),
    ("note", V),
    ("status", V),
    ("reviewedBy", V),
    ("reviewedAt", D),
    ("rejectionReason", V),
    ("createdAt", D),
    ("updatedAt", D),
];

fn percent_discount(subtotal: i128, percent_poisha: i128) -> i128 {
    // HALF_UP(subtotal * percent / 100), percent in poisha units
    // (100% = 10000). Exact, never above subtotal.
    ((subtotal * percent_poisha * 2 + 10_000) / 20_000)
        .min(subtotal)
        .max(0)
}

fn metadata_poisha(v: Option<&Value>) -> i128 {
    match v {
        Some(Value::Number(n)) => parse_poisha(&n.to_string()).max(0),
        _ => 0,
    }
}

/// Tax snapshot from stored `tax` setting (defaults 0/exclusive).
async fn tax_settings(conn: &mut PgConnection) -> Result<(String, bool), ApiError> {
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

fn tax_poisha(taxable: i128, rate_text: &str, inclusive: bool) -> i128 {
    if inclusive || taxable <= 0 {
        return 0;
    }
    let (num, scale) = super::validate::decimal_rational(rate_text);
    if num <= 0 {
        return 0;
    }
    let denom = 100i128 * 10i128.pow(scale);
    (taxable * num * 2 + denom) / (denom * 2)
}

/// Coupon redemption scoped to the path tenant. Returns the
/// internal controller wire shape.
pub async fn apply_coupon(
    conn: &mut PgConnection,
    tenant_id: &str,
    invoice_id: &str,
    code: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('_planId', pv.\"planId\")) AS j \
         FROM \"Invoice\" i \
         LEFT JOIN \"Subscription\" sub ON sub.id = i.\"subscriptionId\" \
         LEFT JOIN \"PlanVersion\" pv ON pv.id = sub.\"planVersionId\" \
         WHERE i.id = $1 LIMIT 1 FOR UPDATE OF i",
        obj_json("i.", INVOICE)
    );
    let mut invoice = fetch_json_row(conn, &sql, &vec![s(invoice_id)])
        .await?
        .ok_or_else(|| not_found("Invoice not found"))?;
    // Expected-tenant scope: another tenant's invoice is a 404
    // (no existence oracle across tenants).
    if invoice["tenantId"].as_str() != Some(tenant_id) {
        return Err(not_found("Invoice not found"));
    }
    let plan_id = invoice
        .as_object_mut()
        .and_then(|o| o.remove("_planId"))
        .and_then(|v| v.as_str().map(str::to_string));
    let coupon_sql = format!(
        "SELECT {} AS j FROM \"Coupon\" WHERE code = $1 LIMIT 1 FOR UPDATE",
        obj_json("", COUPON)
    );
    let coupon = fetch_json_row(conn, &coupon_sql, &vec![s(code)])
        .await?
        .ok_or_else(|| not_found("Coupon code not found"))?;
    if coupon["isActive"].as_bool() != Some(true) {
        return Err(bad("This coupon is not active"));
    }
    if let Some(exp) = coupon["expiresAt"].as_str()
        && exp.trim_end_matches('Z') <= wall_now().as_str()
    {
        return Err(bad("This coupon has expired"));
    }
    let redeemed = coupon["redeemedCount"].as_i64().unwrap_or(0);
    if let Some(cap) = coupon["maxRedemptions"].as_i64()
        && redeemed >= cap
    {
        return Err(bad("This coupon has reached its redemption limit"));
    }
    let plan_ids: Vec<String> = coupon["planIds"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if !plan_ids.is_empty() && !plan_id.as_ref().is_some_and(|p| plan_ids.contains(p)) {
        return Err(bad("This coupon does not apply to this plan"));
    }
    let coupon_id = coupon["id"].as_str().unwrap_or_default().to_string();
    let already = fetch_row(
        conn,
        "SELECT id FROM \"CouponRedemption\" WHERE \"couponId\" = $1 \
         AND \"tenantId\"::text = $2::text LIMIT 1",
        &vec![s(&coupon_id), s(tenant_id)],
    )
    .await?;
    if already.is_some() {
        return Err(conflict("This tenant has already redeemed this coupon"));
    }
    if invoice["status"].as_str() != Some("OPEN") {
        return Err(bad("Coupons apply only to OPEN invoices"));
    }
    if invoice["kind"].as_str() == Some("TOPUP") {
        return Err(ApiError::not_ported(
            "offer applied to TOPUP invoice (email/SMS credit legs)",
        ));
    }
    let subtotal = parse_poisha(invoice["subtotal"].as_str().unwrap_or("0"));
    let value = parse_poisha(coupon["value"].as_str().unwrap_or("0"));
    let discount = if coupon["type"].as_str() == Some("PERCENT") {
        percent_discount(subtotal, value)
    } else {
        value.min(subtotal).max(0)
    };
    let legs = fetch_row(
        conn,
        "SELECT (SELECT count(*)::text FROM \"Payment\" WHERE \"invoiceId\" = $1) AS payments, \
         (SELECT count(*)::text FROM \"CreditNote\" WHERE \"appliedInvoiceId\" = $1) AS credits",
        &vec![s(invoice_id)],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    if legs.get::<String, _>("payments") != "0" || legs.get::<String, _>("credits") != "0" {
        return Err(bad(
            "Invoice already has payments or applied credit — the discount cannot be changed",
        ));
    }
    if !(0..=subtotal).contains(&discount) {
        return Err(bad("Discount must be between 0 and the invoice subtotal"));
    }
    let non_taxable = metadata_poisha(invoice["metadata"].get("trustedDepositAmount"));
    let taxable = (subtotal - discount - non_taxable).max(0);
    let (rate, inclusive) = tax_settings(conn).await?;
    let tax = tax_poisha(taxable, &rate, inclusive);
    let total = subtotal - discount + tax;
    let now = wall_now();
    let update_sql = format!(
        "UPDATE \"Invoice\" SET discount = $1::numeric, tax = $2::numeric, \
         total = $3::numeric, \"updatedAt\" = $4::timestamp \
         WHERE id = $5 AND status = 'OPEN'::\"InvoiceStatus\" RETURNING {} AS j",
        obj_json("", INVOICE)
    );
    let mut updated = fetch_json_row(
        conn,
        &update_sql,
        &vec![
            s(&fmt_poisha(discount)),
            s(&fmt_poisha(tax)),
            s(&fmt_poisha(total)),
            s(&now),
            s(invoice_id),
        ],
    )
    .await?
    .ok_or_else(|| bad("Discounts apply only to OPEN invoices"))?;
    sqlx::query(
        "INSERT INTO \"CouponRedemption\" (\"id\",\"couponId\",\"tenantId\",\"invoiceId\",\
         \"createdAt\") VALUES ($1,$2,$3::uuid,$4,$5::timestamp) RETURNING id",
    )
    .bind(new_id())
    .bind(&coupon_id)
    .bind(tenant_id)
    .bind(invoice_id)
    .bind(&now)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|e| {
        if e.as_database_error()
            .is_some_and(|d| d.code().as_deref() == Some("23505"))
        {
            conflict("This tenant has already redeemed this coupon")
        } else {
            db_err(e)
        }
    })?;
    let counted = fetch_json_row(
        conn,
        &format!(
            "UPDATE \"Coupon\" SET \"redeemedCount\" = \"redeemedCount\" + 1, \
             \"updatedAt\" = $1::timestamp WHERE id = $2 AND \
             (\"maxRedemptions\" IS NULL OR \"redeemedCount\" < \"maxRedemptions\") \
             RETURNING {} AS j",
            obj_json("", COUPON)
        ),
        &vec![s(&now), s(&coupon_id)],
    )
    .await?;
    if counted.is_none() {
        return Err(bad("This coupon has reached its redemption limit"));
    }
    let (status, transitioned, ..) = settle_invoice(conn, invoice_id).await?;
    let mut activated = false;
    if status == "PAID"
        && let Some(effect) = invoice_effect(conn, invoice_id, false).await?
    {
        let effects = paid_effects(conn, &effect, transitioned).await?;
        activated = effects.extended_end.is_some();
    }
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("status".into(), json!(status));
    }
    Ok(json!({
        "discount": num_poisha(discount),
        "invoiceStatus": status,
        "activated": activated,
        "invoice": {
            "id": updated["id"],
            "number": updated["number"],
            "subtotal": num_poisha(parse_poisha(updated["subtotal"].as_str().unwrap_or("0"))),
            "discount": num_poisha(discount),
            "tax": num_poisha(tax),
            "total": num_poisha(total),
            "status": status,
        },
    }))
}

/// Proof submission whole-op (invoice FOR UPDATE, method checks,
/// duplicate transaction guard + partial-unique backstop).
#[allow(clippy::too_many_arguments)]
pub async fn submit_proof(
    conn: &mut PgConnection,
    tenant_id: &str,
    invoice_id: &str,
    method_id: &str,
    amount_poisha: i128,
    transaction_id: &str,
    sender_number: Option<&str>,
    note: Option<&str>,
) -> Result<Value, ApiError> {
    let invoice = fetch_row(
        conn,
        "SELECT id, \"tenantId\"::text AS \"tenantId\", status::text AS status, number FROM \"Invoice\" \
         WHERE id = $1 LIMIT 1 FOR UPDATE",
        &vec![s(invoice_id)],
    )
    .await?
    .ok_or_else(|| not_found("Invoice not found"))?;
    if invoice.get::<String, _>("tenantId") != tenant_id {
        return Err(bad("The invoice does not belong to this tenant"));
    }
    let status: String = invoice.get("status");
    if status != "OPEN" {
        return Err(conflict(&format!(
            "This invoice is {status} and cannot take a payment proof"
        )));
    }
    let method = fetch_row(
        conn,
        "SELECT id, \"isActive\", visibility::text AS visibility, name, type::text AS type \
         FROM \"PaymentMethod\" WHERE id = $1 LIMIT 1",
        &vec![s(method_id)],
    )
    .await?
    .ok_or_else(|| not_found("Payment method not found"))?;
    if !method.get::<bool, _>("isActive") {
        return Err(bad("This payment method is not active"));
    }
    if method.get::<String, _>("visibility") == "ADMIN_ONLY" {
        return Err(bad("This payment method is not available"));
    }
    let transaction_id = transaction_id.trim();
    let existing = fetch_row(
        conn,
        "SELECT id FROM \"PaymentProof\" WHERE \"methodId\" = $1 \
         AND \"transactionId\" = $2 AND status IN \
         ('PENDING'::\"PaymentProofStatus\", 'APPROVED'::\"PaymentProofStatus\") LIMIT 1",
        &vec![s(method_id), s(transaction_id)],
    )
    .await?;
    if existing.is_some() {
        return Err(conflict(
            "This transaction id was already submitted for this payment method",
        ));
    }
    let now = wall_now();
    let insert_sql = format!(
        "INSERT INTO \"PaymentProof\" (\"id\", \"invoiceId\", \"tenantId\", \"methodId\", \
         \"amount\", \"transactionId\", \"senderNumber\", \"screenshotUrl\", \"note\", \
         \"status\", \"reviewedBy\", \"reviewedAt\", \"rejectionReason\", \
         \"createdAt\", \"updatedAt\") VALUES ($1, $2, $3::uuid, $4, $5::numeric, $6, \
         $7, NULL, $8, 'PENDING'::\"PaymentProofStatus\", NULL, NULL, NULL, \
         $9::timestamp, $9::timestamp) RETURNING {} AS j",
        obj_json("", PROOF)
    );
    let mut proof = fetch_json_row(
        conn,
        &insert_sql,
        &vec![
            s(&new_id()),
            s(invoice_id),
            s(tenant_id),
            s(method_id),
            s(&fmt_poisha(amount_poisha)),
            s(transaction_id),
            sender_number.map(str::to_string),
            note.map(str::to_string),
            s(&now),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    if let Some(obj) = proof.as_object_mut() {
        obj.insert(
            "method".into(),
            json!({
                "id": method.get::<String, _>("id"),
                "name": method.get::<String, _>("name"),
                "type": method.get::<String, _>("type"),
            }),
        );
    }
    Ok(proof)
}

/// Invoice PDF bytes + filename, owner-scoped by caller check
/// inside (another tenant's invoice = None -> 404).
pub async fn invoice_pdf(
    conn: &mut PgConnection,
    tenant_id: &str,
    invoice_id: &str,
) -> Result<Option<(String, Vec<u8>)>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('_tenantName', t.name, '_tenantSlug', t.slug, \
         '_ownerEmail', t.\"ownerEmail\")) AS j \
         FROM \"Invoice\" i JOIN \"Tenant\" t ON t.id = i.\"tenantId\" \
         WHERE i.id = $1 LIMIT 1",
        obj_json("i.", INVOICE)
    );
    let Some(mut detail) = fetch_json_row(conn, &sql, &vec![s(invoice_id)]).await? else {
        return Ok(None);
    };
    if detail["tenantId"].as_str() != Some(tenant_id) {
        return Ok(None);
    }
    let line_cols: &[Col] = &[
        ("description", V),
        ("quantity", V),
        ("unitPrice", M),
        ("amount", M),
    ];
    let lines: Vec<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT {} AS j FROM \"InvoiceLine\" WHERE \"invoiceId\" = $1 ORDER BY id ASC",
        obj_json("", line_cols)
    )))
    .bind(invoice_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let payments: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT amount::text, \
         to_char(\"receivedAt\" AT TIME ZONE 'UTC','YYYY-MM-DD') , reference \
         FROM \"Payment\" WHERE \"invoiceId\" = $1 ORDER BY id ASC",
    )
    .bind(invoice_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let credit_row = fetch_row(
        conn,
        "SELECT COALESCE(sum(amount), 0)::text AS credit FROM \"CreditNote\" \
         WHERE \"appliedInvoiceId\" = $1",
        &vec![s(invoice_id)],
    )
    .await?;
    let credit = credit_row
        .map(|r| parse_poisha(&r.get::<String, _>("credit")))
        .unwrap_or(0);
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
        .unwrap_or("support@ecomate.bd");
    let currency = detail["currency"].as_str().unwrap_or("BDT").to_string();
    let money = |v: &Value| fmt_poisha(parse_poisha(v.as_str().unwrap_or("0")));
    let date = |v: &Value| {
        v.as_str()
            .map(|t| t.chars().take(10).collect::<String>())
            .unwrap_or_else(|| "-".into())
    };
    let mut out: Vec<String> = vec![
        platform.to_string(),
        format!(
            "Invoice {} ({})",
            detail["number"].as_str().unwrap_or_default(),
            detail["status"].as_str().unwrap_or_default()
        ),
        format!(
            "Tenant: {} ({})",
            detail["_tenantName"].as_str().unwrap_or_default(),
            detail["_tenantSlug"].as_str().unwrap_or_default()
        ),
    ];
    if let Some(email) = detail["_ownerEmail"].as_str().filter(|e| !e.is_empty()) {
        out.push(format!("Owner: {email}"));
    }
    out.push(format!("Issued: {}", date(&detail["createdAt"])));
    out.push(format!("Due: {}", date(&detail["dueAt"])));
    if !detail["periodStart"].is_null() || !detail["periodEnd"].is_null() {
        out.push(format!(
            "Period: {} to {}",
            date(&detail["periodStart"]),
            date(&detail["periodEnd"])
        ));
    }
    out.push(String::new());
    for line in &lines {
        out.push(format!(
            "{} x {} @ {} = {} {}",
            line["description"].as_str().unwrap_or_default(),
            line["quantity"],
            money(&line["unitPrice"]),
            money(&line["amount"]),
            currency
        ));
    }
    out.push(String::new());
    out.push(format!(
        "Subtotal: {} {currency}",
        money(&detail["subtotal"])
    ));
    out.push(format!(
        "Discount: {} {currency}",
        money(&detail["discount"])
    ));
    out.push(format!("Tax: {} {currency}", money(&detail["tax"])));
    out.push(format!("Total: {} {currency}", money(&detail["total"])));
    let mut paid: i128 = 0;
    for (amount, received, reference) in &payments {
        paid += parse_poisha(amount);
        out.push(format!(
            "Payment {} {currency} on {}{}",
            fmt_poisha(parse_poisha(amount)),
            received.as_deref().unwrap_or("-"),
            reference
                .as_deref()
                .map(|r| format!(" (ref {r})"))
                .unwrap_or_default()
        ));
    }
    if credit > 0 {
        out.push(format!("Credit applied: {} {currency}", fmt_poisha(credit)));
    }
    let remaining = (parse_poisha(detail["total"].as_str().unwrap_or("0")) - paid - credit).max(0);
    out.push(format!("Remaining: {} {currency}", fmt_poisha(remaining)));
    out.push(String::new());
    out.push(format!("Support: {support}"));
    let filename = format!(
        "invoice-{}.pdf",
        detail["number"].as_str().unwrap_or_default()
    );
    let _ = &mut detail;
    Ok(Some((filename, pdf::render(&out))))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn percent_exact() {
        assert_eq!(percent_discount(427, 5000), 214);
        assert_eq!(percent_discount(10000, 10000), 10000);
        assert_eq!(percent_discount(9999, 3333), 3333);
    }
}
