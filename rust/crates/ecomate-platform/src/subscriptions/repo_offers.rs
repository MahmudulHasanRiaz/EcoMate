//! Trusted postpaid enable/disable + enforcement offers
//! create/apply (wave 18). Node evidence:
//! `billing.money.drizzle.ts` enableTrustedWholeOpRow /
//! applyOfferToInvoiceRow, `billing.writes.drizzle.ts`
//! disableTrustedWholeOpRow / createCouponWholeOpRow,
//! `offers.service.ts` createOffer validation. Money integer
//! poisha; conditional claims (revokedAt IS NULL, OPEN,
//! cap-conditional counter, (couponId,tenantId) unique) are
//! the exactly-once guards. Platform tenantId binds `$n::uuid`.

use serde_json::{Value, json};
use sqlx::{PgConnection, Row};

use super::repo_invoice::{COUPON, INVOICE, Line, create_invoice_core, tax_poisha, tax_settings};
use super::repo_money::{
    apply_paid_deposit, bad, conflict, fetch_json_row, fetch_row, fmt_poisha, invoice_effect,
    not_found, num_poisha, paid_effects, parse_poisha, s, settle_invoice,
};
use crate::error::ApiError;
use crate::rowjson::{db_err, new_id, obj_json, wall_now};

/// Metadata JSON number -> poisha (Node metadataMoneyText:
/// non-number/non-finite/negative -> 0, HALF_UP once).
fn metadata_poisha(v: Option<&Value>) -> i128 {
    match v {
        Some(Value::Number(n)) => parse_poisha(&n.to_string()).max(0),
        _ => 0,
    }
}

/// OPEN initial/topup deposit invoices not yet applied.
async fn unpaid_deposit_due(conn: &mut PgConnection, tenant_id: &str) -> Result<i128, ApiError> {
    let rows = sqlx::query(
        "SELECT metadata FROM \"Invoice\" WHERE \"tenantId\"::text = $1::text \
         AND status = 'OPEN'::\"InvoiceStatus\" \
         AND metadata->>'trustedDepositKind' IN ('initial','topup')",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut sum: i128 = 0;
    for row in rows {
        let meta: Value = row.get::<Option<Value>, _>("metadata").unwrap_or(json!({}));
        if meta
            .get("trustedDepositAppliedAt")
            .is_some_and(|v| !v.is_null())
        {
            continue;
        }
        sum += metadata_poisha(meta.get("trustedDepositAmount"));
    }
    Ok(sum)
}

/// Exact trusted status (Node TrustedPostpaidStatus shape).
async fn trusted_status_value(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let grant = fetch_row(
        conn,
        "SELECT \"depositHeldAmount\"::text AS held, \"peakMonthlyAmount\"::text AS peak, \
         reason, (\"revokedAt\" IS NULL) AS active, \
         to_char(\"createdAt\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created \
         FROM \"PostpaidGrant\" WHERE \"tenantId\"::text = $1::text AND metric = '*' LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?;
    let Some(grant) = grant else {
        return Ok(json!({
            "enabled": false, "depositHeld": 0, "peakMonthly": 0,
            "requiredDeposit": 0, "unpaidDepositDue": 0,
            "currency": "BDT", "reason": Value::Null, "grantedAt": Value::Null,
        }));
    };
    let held = parse_poisha(&grant.get::<String, _>("held"));
    let peak = parse_poisha(&grant.get::<String, _>("peak"));
    let unpaid = unpaid_deposit_due(conn, tenant_id).await?;
    Ok(json!({
        "enabled": grant.get::<bool, _>("active"),
        "depositHeld": num_poisha(held),
        "peakMonthly": num_poisha(peak),
        "requiredDeposit": num_poisha(peak),
        "unpaidDepositDue": num_poisha(unpaid),
        "currency": "BDT",
        "reason": grant.get::<Option<String>, _>("reason"),
        "grantedAt": grant.get::<Option<String>, _>("created"),
    }))
}

/// Self-heal: apply every PAID-but-unapplied deposit invoice
/// (Node applyUnappliedPaidDepositsSql, in this tx).
async fn apply_unapplied_paid_deposits(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<(), ApiError> {
    let rows = sqlx::query(
        "SELECT id, metadata FROM \"Invoice\" WHERE \"tenantId\"::text = $1::text \
         AND status = 'PAID'::\"InvoiceStatus\" \
         AND metadata->>'trustedDepositKind' IN ('initial','topup') \
         ORDER BY \"createdAt\" ASC, id ASC",
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for row in rows {
        let meta: Value = row.get::<Option<Value>, _>("metadata").unwrap_or(json!({}));
        if meta
            .get("trustedDepositAppliedAt")
            .is_some_and(|v| !v.is_null())
        {
            continue;
        }
        apply_paid_deposit(conn, &row.get::<String, _>("id")).await?;
    }
    Ok(())
}

/// POST enforcement/trusted-postpaid/enable — Node
/// enableTrustedWholeOpRow: advisory lock, paid-deposit sweep,
/// grant FOR UPDATE, peak seeded at the estimate, deposit
/// invoice for estimate - held - unpaid (clamped 0).
pub async fn enable_trusted(
    conn: &mut PgConnection,
    tenant_id: &str,
    estimate_poisha: i128,
    actor_id: &str,
    reason: Option<&str>,
) -> Result<Value, ApiError> {
    if estimate_poisha < 0 {
        return Err(bad("Initial deposit must be a number of 0 or more"));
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
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("billing-trusted:{tenant_id}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    apply_unapplied_paid_deposits(conn, tenant_id).await?;
    let existing = fetch_row(
        conn,
        "SELECT id, \"depositHeldAmount\"::text AS held, \
         \"peakMonthlyAmount\"::text AS peak FROM \"PostpaidGrant\" \
         WHERE \"tenantId\"::text = $1::text AND metric = '*' LIMIT 1 FOR UPDATE",
        &vec![s(tenant_id)],
    )
    .await?;
    let now = wall_now();
    let (held, peak) = match &existing {
        Some(row) => (
            parse_poisha(&row.get::<String, _>("held")),
            parse_poisha(&row.get::<String, _>("peak")).max(estimate_poisha),
        ),
        None => (0, estimate_poisha),
    };
    match &existing {
        Some(row) => {
            fetch_row(
                conn,
                "UPDATE \"PostpaidGrant\" SET \"revokedAt\" = NULL, \"revokedById\" = NULL, \
                 \"grantedById\" = COALESCE($1,\"grantedById\"), \
                 reason = COALESCE($2,reason), \"peakMonthlyAmount\" = $3::numeric, \
                 \"updatedAt\" = $4::timestamp WHERE id = $5 RETURNING id",
                &vec![
                    s(actor_id),
                    reason.map(str::to_string),
                    s(&fmt_poisha(peak)),
                    s(&now),
                    s(&row.get::<String, _>("id")),
                ],
            )
            .await?;
        }
        None => {
            fetch_row(
                conn,
                "INSERT INTO \"PostpaidGrant\" (\"id\",\"tenantId\",\"metric\",\"grantedById\",\
                 \"reason\",\"revokedAt\",\"revokedById\",\"depositHeldAmount\",\
                 \"peakMonthlyAmount\",\"createdAt\",\"updatedAt\") VALUES \
                 ($1,$2::uuid,'*',$3,$4,NULL,NULL,0,$5::numeric,$6::timestamp,$6::timestamp) \
                 RETURNING id",
                &vec![
                    s(&new_id()),
                    s(tenant_id),
                    s(actor_id),
                    reason.map(str::to_string),
                    s(&fmt_poisha(peak)),
                    s(&now),
                ],
            )
            .await?;
        }
    }
    let unpaid = unpaid_deposit_due(conn, tenant_id).await?;
    let due = (estimate_poisha - held - unpaid).max(0);
    let mut invoice_out = Value::Null;
    if due > 0 {
        let metadata = json!({
            "trustedDepositAmount": num_poisha(due),
            "trustedDepositKind": "initial",
            "requiredDeposit": num_poisha(estimate_poisha),
        });
        let lines = vec![Line {
            description: "Trusted postpaid security deposit (held — refundable on closure \
                          after all dues are settled)"
                .to_string(),
            quantity: 1,
            unit_poisha: due,
        }];
        let (invoice, invoice_id, status) = create_invoice_core(
            conn,
            tenant_id,
            None,
            &lines,
            0,
            "0",
            false,
            None,
            None,
            None,
            Some(
                "Security deposit for trusted postpaid billing. Held, not revenue: it always \
                 equals your highest monthly bill and is refundable on closure after all dues \
                 are settled.",
            ),
            &metadata,
        )
        .await?;
        if status == "PAID" {
            apply_paid_deposit(conn, &invoice_id).await?;
        }
        invoice_out = json!({
            "id": invoice["id"],
            "number": invoice["number"],
            "total": invoice["total"],
            "status": status,
        });
    }
    Ok(json!({
        "status": trusted_status_value(conn, tenant_id).await?,
        "depositDue": num_poisha(due),
        "invoice": invoice_out,
    }))
}

/// POST enforcement/trusted-postpaid/disable — conditional
/// revoke; held/peak stay recorded. Returns the status shape.
pub async fn disable_trusted(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let grant = fetch_row(
        conn,
        "SELECT id, (\"revokedAt\" IS NULL) AS active FROM \"PostpaidGrant\" \
         WHERE \"tenantId\"::text = $1::text AND metric = '*' LIMIT 1 FOR UPDATE",
        &vec![s(tenant_id)],
    )
    .await?;
    let Some(grant) = grant.filter(|g| g.get::<bool, _>("active")) else {
        return Err(not_found("Tenant does not have trusted postpaid enabled"));
    };
    let claimed = fetch_row(
        conn,
        "UPDATE \"PostpaidGrant\" SET \"revokedAt\" = $1::timestamp, \
         \"revokedById\" = $2, \"updatedAt\" = $1::timestamp \
         WHERE id = $3 AND \"revokedAt\" IS NULL RETURNING id",
        &vec![
            s(&wall_now()),
            s(actor_id),
            s(&grant.get::<String, _>("id")),
        ],
    )
    .await?;
    if claimed.is_none() {
        return Err(not_found("Tenant does not have trusted postpaid enabled"));
    }
    trusted_status_value(conn, tenant_id).await
}

/// POST enforcement/offers — Node createOffer insert leg:
/// per-code advisory lock + pre-check (409 offer message),
/// exact value, active coupon row.
#[allow(clippy::too_many_arguments)]
pub async fn create_offer(
    conn: &mut PgConnection,
    code: &str,
    ty: &str,
    value_poisha: i128,
    duration: &str,
    duration_months: Option<i64>,
    plan_ids: &[String],
    max_redemptions: Option<i64>,
    expires_wall: Option<String>,
) -> Result<Value, ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("ecomate:coupon-code:{code}"))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let existing = fetch_row(
        conn,
        "SELECT id FROM \"Coupon\" WHERE code = $1 LIMIT 1",
        &vec![s(code)],
    )
    .await?;
    if existing.is_some() {
        return Err(conflict("An offer with this code already exists"));
    }
    if value_poisha <= 0 {
        return Err(bad("Coupon value must be at least 0.01"));
    }
    let plan_ids_text = format!(
        "{{{}}}",
        plan_ids
            .iter()
            .map(|p| format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\"")))
            .collect::<Vec<_>>()
            .join(",")
    );
    let sql = format!(
        "INSERT INTO \"Coupon\" (id, code, type, value, duration, \"durationMonths\", \
         \"planIds\", \"maxRedemptions\", \"redeemedCount\", \"expiresAt\", \"isActive\", \
         \"createdAt\", \"updatedAt\") VALUES ($1,$2,$3::\"CouponType\",$4::numeric,\
         $5::\"CouponDuration\",$6::int,$7::text[],$8::int,0,$9::timestamp,true,\
         $10::timestamp,$10::timestamp) RETURNING {} AS j",
        obj_json("", COUPON)
    );
    let binds = vec![
        s(&new_id()),
        s(code),
        s(ty),
        s(&fmt_poisha(value_poisha)),
        s(duration),
        duration_months.map(|n| n.to_string()),
        s(&plan_ids_text),
        max_redemptions.map(|n| n.to_string()),
        expires_wall,
        s(&wall_now()),
    ];
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql.as_str()));
    for b in &binds {
        q = q.bind(b.as_deref());
    }
    q.fetch_one(&mut *conn).await.map_err(|e| {
        if e.as_database_error()
            .is_some_and(|d| d.code().as_deref() == Some("23505"))
        {
            conflict("An offer with this code already exists")
        } else {
            db_err(e)
        }
    })
}

/// Percent discount exact: HALF_UP(subtotal * percent / 100)
/// capped at subtotal (value_poisha = percent * 100).
pub(super) fn percent_discount(subtotal: i128, value_poisha: i128) -> i128 {
    if subtotal <= 0 || value_poisha <= 0 {
        return 0;
    }
    ((subtotal * value_poisha * 2 + 10_000) / 20_000).min(subtotal)
}

/// POST enforcement/invoices/{invoiceId}/offers — Node
/// applyOfferToInvoiceRow: invoice+coupon FOR UPDATE,
/// validateCoupon order/messages before the OPEN check, exact
/// discount + tax recompute (non-taxable deposit leg),
/// redemption claim + cap-conditional counter, settle, paid
/// effects on zero-total PAID. TOPUP conditional 501 before
/// any write (top-up credit legs not wired, wave-14 rule).
pub async fn apply_offer(
    conn: &mut PgConnection,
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
    let plan_id = invoice
        .as_object_mut()
        .and_then(|o| o.remove("_planId"))
        .and_then(|v| v.as_str().map(str::to_string));
    let tenant_id = invoice["tenantId"].as_str().unwrap_or_default().to_string();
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
        // ISO-UTC text compares lexicographically at same shape.
        return Err(bad("This coupon has expired"));
    }
    let redeemed_count = coupon["redeemedCount"].as_i64().unwrap_or(0);
    if let Some(cap) = coupon["maxRedemptions"].as_i64()
        && redeemed_count >= cap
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
        &vec![s(&coupon_id), s(&tenant_id)],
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
    .ok_or_else(|| ApiError(ecomate_core::error::HttpError::internal()))?;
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
    // Redemption claim: unique (couponId, tenantId) backstop.
    let redemption = sqlx::query(
        "INSERT INTO \"CouponRedemption\" (\"id\",\"couponId\",\"tenantId\",\"invoiceId\",\
         \"createdAt\") VALUES ($1,$2,$3::uuid,$4,$5::timestamp) RETURNING id",
    )
    .bind(new_id())
    .bind(&coupon_id)
    .bind(&tenant_id)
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
    let _ = redemption;
    let counted_sql = format!(
        "UPDATE \"Coupon\" SET \"redeemedCount\" = \"redeemedCount\" + 1, \
         \"updatedAt\" = $1::timestamp WHERE id = $2 AND \
         (\"maxRedemptions\" IS NULL OR \"redeemedCount\" < \"maxRedemptions\") \
         RETURNING {} AS j",
        obj_json("", COUPON)
    );
    let counted = fetch_json_row(conn, &counted_sql, &vec![s(&now), s(&coupon_id)])
        .await?
        .ok_or_else(|| bad("This coupon has reached its redemption limit"))?;
    let (status, _transitioned, ..) = settle_invoice(conn, invoice_id).await?;
    let mut activated = false;
    if status == "PAID"
        && let Some(effect) = invoice_effect(conn, invoice_id, false).await?
    {
        let effects = paid_effects(conn, &effect, true).await?;
        activated = effects.extended_end.is_some();
    }
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("status".into(), json!(status));
    }
    Ok(json!({
        "invoice": updated,
        "coupon": counted,
        "discount": num_poisha(discount),
        "invoiceStatus": status,
        "activated": activated,
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn percent_discount_exact() {
        // Node float divergence pinned in domain: 50% of 4.27
        // is 214 poisha exact (float round2 gave 213).
        assert_eq!(percent_discount(427, 5000), 214);
        assert_eq!(percent_discount(10000, 10000), 10000);
        assert_eq!(percent_discount(9999, 3333), 3333);
        assert_eq!(percent_discount(0, 5000), 0);
    }

    #[test]
    fn metadata_money() {
        assert_eq!(metadata_poisha(Some(&json!(12.345))), 1235);
        assert_eq!(metadata_poisha(Some(&json!(-5))), 0);
        assert_eq!(metadata_poisha(Some(&json!("9"))), 0);
        assert_eq!(metadata_poisha(None), 0);
    }
}
