//! Plan-change money legs (wave 28 lane 2): quote create/accept,
//! internal request create, request apply + approve-payment.
//! One audit tx per operation; status transitions are conditional
//! claims executed after the metered close-out verification and
//! before any other write, so a lost race rolls everything back.
//! Money is integer poisha, HALF_UP once per persisted field;
//! tenantId binds $n::uuid and decodes ::text.

use ecomate_domain::billing::{BillingInterval, add_interval};
use serde_json::{Value, json};
use sqlx::PgConnection;
use time::OffsetDateTime;

use super::repo;
use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_json, fetch_json_one, new_id, wall_now};
use ecomate_core::error::HttpError;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

fn conflict(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(m))
}

/// Exact poisha from decimal text, HALF_UP once at 2dp.
pub fn parse_poisha(text: &str) -> i128 {
    let t = text.trim();
    let (neg, rest) = match t.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, t.strip_prefix('+').unwrap_or(t)),
    };
    let (whole, frac) = match rest.split_once('.') {
        Some((w, f)) => (w, f),
        None => (rest, ""),
    };
    let whole_val: i128 = whole.parse().unwrap_or(0);
    let mut cents: i128 = frac
        .bytes()
        .take(2)
        .fold(0i128, |acc, b| acc * 10 + i128::from(b - b'0'));
    if frac.len() == 1 {
        cents *= 10;
    }
    if frac.len() > 2 && frac.as_bytes()[2] >= b'5' {
        cents += 1;
    }
    let total = whole_val * 100 + cents;
    if neg { -total } else { total }
}

fn fmt_poisha(poisha: i128) -> String {
    let sign = if poisha < 0 { "-" } else { "" };
    let abs = poisha.abs();
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

fn poisha_number(poisha: i128) -> Value {
    let text = fmt_poisha(poisha);
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    serde_json::from_str(trimmed).unwrap_or(Value::Null)
}

fn div_half_up(numerator: i128, denominator: i128) -> i128 {
    if denominator <= 0 {
        return 0;
    }
    (numerator * 2 + denominator) / (denominator * 2)
}

fn decimal_rational(text: &str) -> (i128, u32) {
    let t = text.trim();
    let plain = if t.contains(['e', 'E']) {
        t.parse::<f64>()
            .map(|v| format!("{v:.10}"))
            .unwrap_or_else(|_| "0".into())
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
    let num: i128 = format!("{whole}{frac}").parse().unwrap_or(0);
    (if neg { -num } else { num }, frac.len() as u32)
}

fn wall_of(t: OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

fn parse_wall(text: Option<&str>) -> Option<OffsetDateTime> {
    let text = text?;
    OffsetDateTime::parse(
        &format!("{}Z", text.trim_end_matches('Z').replace(' ', "T")),
        &time::format_description::well_known::Rfc3339,
    )
    .ok()
}

fn interval_of(raw: &str) -> BillingInterval {
    match raw {
        "YEARLY" => BillingInterval::Yearly,
        "CUSTOM" => BillingInterval::Custom,
        "ONE_TIME" => BillingInterval::OneTime,
        _ => BillingInterval::Monthly,
    }
}

struct Target {
    plan_id: String,
    plan_version_id: String,
    plan_name: String,
    plan_slug: String,
    price_poisha: i128,
    currency: String,
    interval: String,
    interval_days: Option<i64>,
    features: Value,
    limits: Value,
    pricing: Value,
}

async fn fetch_target(conn: &mut PgConnection, plan_version_id: &str) -> Result<Target, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('planId', pv.\"planId\", 'planName', p.name, 'planSlug', p.slug, \
           'price', pv.price::text, 'currency', pv.currency, \
           'interval', pv.interval::text, 'intervalDays', pv.\"intervalDays\", \
           'features', pv.features, 'limits', pv.limits, 'pricing', pv.pricing, \
           'archivedAt', to_char(pv.\"archivedAt\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"PlanVersion\" pv JOIN \"Plan\" p ON p.id = pv.\"planId\" \
         WHERE pv.id = $1 LIMIT 1",
        &[some(plan_version_id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Plan version"))?;
    if !row["archivedAt"].is_null() {
        return Err(bad("This plan version is archived"));
    }
    Ok(Target {
        plan_id: row["planId"].as_str().unwrap_or_default().to_string(),
        plan_version_id: plan_version_id.to_string(),
        plan_name: row["planName"].as_str().unwrap_or_default().to_string(),
        plan_slug: row["planSlug"].as_str().unwrap_or_default().to_string(),
        price_poisha: parse_poisha(row["price"].as_str().unwrap_or("0")),
        currency: row["currency"].as_str().unwrap_or("BDT").to_string(),
        interval: row["interval"].as_str().unwrap_or("MONTHLY").to_string(),
        interval_days: row["intervalDays"].as_i64(),
        features: row["features"].clone(),
        limits: row["limits"].clone(),
        pricing: row["pricing"].clone(),
    })
}

async fn next_invoice_number(conn: &mut PgConnection) -> Result<String, ApiError> {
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
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('count', count(*)) FROM \"Invoice\" \
         WHERE \"createdAt\" >= $1::timestamp AND \"createdAt\" < $2::timestamp",
        &[
            some(&format!(
                "{:04}-{:02}-01T00:00:00.000",
                now.year(),
                u8::from(now.month())
            )),
            some(&format!("{ny:04}-{nm:02}-01T00:00:00.000")),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let count = row["count"].as_i64().unwrap_or(0);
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
        if fetch_json_one(
            conn,
            "SELECT to_jsonb(id) FROM \"Invoice\" WHERE number = $1 LIMIT 1",
            &[some(&candidate)],
        )
        .await?
        .is_none()
        {
            return Ok(candidate);
        }
    }
    Ok(format!(
        "{prefix}{:06}",
        (now.unix_timestamp_nanos() / 1_000_000) % 1_000_000
    ))
}

struct MintLine {
    description: String,
    unit_price_poisha: i128,
}

/// Mint an invoice: exact poisha lines, prepared tax snapshot,
/// open-credit spend (conditional claims, split excess), settle
/// to PAID when fully covered.
#[allow(clippy::too_many_arguments)]
async fn mint_invoice(
    conn: &mut PgConnection,
    tenant_id: &str,
    subscription_id: Option<&str>,
    lines: &[MintLine],
    discount_poisha: i128,
    metadata: &Value,
    period_start: &str,
    period_end: &str,
    tax_rate_text: &str,
    tax_inclusive: bool,
    now_wall: &str,
    kind: &str,
    notes: Option<&str>,
) -> Result<Value, ApiError> {
    if lines.is_empty() {
        return Err(bad("An invoice needs at least one line"));
    }
    let subtotal: i128 = lines.iter().map(|l| l.unit_price_poisha.max(0)).sum();
    let discount = discount_poisha.clamp(0, subtotal);
    let taxable = subtotal - discount;
    let (rate_num, rate_scale) = decimal_rational(tax_rate_text);
    let tax = if tax_inclusive || taxable <= 0 || rate_num <= 0 {
        0
    } else {
        div_half_up(taxable * rate_num, 100 * 10i128.pow(rate_scale))
    };
    let total = subtotal - discount + tax;
    let number = next_invoice_number(conn).await?;
    let invoice_id = new_id();
    let now = now_wall.to_string();
    let due = wall_of(
        parse_wall(Some(now_wall)).unwrap_or_else(OffsetDateTime::now_utc)
            + time::Duration::days(7),
    );
    sqlx::query(
        "INSERT INTO \"Invoice\" (\"id\", \"tenantId\", \"subscriptionId\", \"number\", \
         \"status\", \"subtotal\", \"discount\", \"tax\", \"total\", \"currency\", \"dueAt\", \
         \"paidAt\", \"periodStart\", \"periodEnd\", \"notes\", \"kind\", \"metadata\", \
         \"createdAt\", \"updatedAt\") VALUES ($1, $2::uuid, $3, $4, \
         'OPEN'::\"InvoiceStatus\", $5::numeric, $6::numeric, $7::numeric, \
         $8::numeric, 'BDT', $9::timestamp, NULL, $10::timestamp, $11::timestamp, \
         $14, $15::\"InvoiceKind\", $12::jsonb, $13::timestamp, $13::timestamp)",
    )
    .bind(&invoice_id)
    .bind(tenant_id)
    .bind(subscription_id)
    .bind(&number)
    .bind(fmt_poisha(subtotal))
    .bind(fmt_poisha(discount))
    .bind(fmt_poisha(tax))
    .bind(fmt_poisha(total))
    .bind(&due)
    .bind(period_start)
    .bind(period_end)
    .bind(metadata.to_string())
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut line_views: Vec<Value> = Vec::new();
    for line in lines {
        sqlx::query(
            "INSERT INTO \"InvoiceLine\" (\"id\", \"invoiceId\", \"description\", \
             \"quantity\", \"unitPrice\", \"amount\") VALUES \
             ($1, $2, $3, 1, $4::numeric, $4::numeric)",
        )
        .bind(new_id())
        .bind(&invoice_id)
        .bind(&line.description)
        .bind(fmt_poisha(line.unit_price_poisha.max(0)))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        line_views.push(json!({
            "description": line.description,
            "quantity": 1,
            "unitPrice": poisha_number(line.unit_price_poisha.max(0)),
            "amount": poisha_number(line.unit_price_poisha.max(0)),
        }));
    }
    // Open credit, oldest first, conditional claim + split excess.
    let mut remaining = total;
    let mut credit_applied: i128 = 0;
    if remaining > 0 {
        let notes = fetch_json(
            conn,
            "SELECT jsonb_build_object('id', id, 'amount', amount::text, \
               'currency', currency) FROM \"CreditNote\" \
             WHERE \"tenantId\"::text = $1::text AND \"appliedInvoiceId\" IS NULL \
             ORDER BY \"createdAt\" ASC, id ASC",
            &[some(tenant_id)],
        )
        .await?;
        for note in notes {
            if remaining <= 0 {
                break;
            }
            let note_id = note["id"].as_str().unwrap_or_default().to_string();
            let claimed = fetch_json_one(
                conn,
                "UPDATE \"CreditNote\" SET \"appliedInvoiceId\" = $1 \
                 WHERE id = $2 AND \"appliedInvoiceId\" IS NULL RETURNING to_jsonb(id)",
                &[some(&invoice_id), some(&note_id)],
            )
            .await?;
            if claimed.is_none() {
                continue;
            }
            let amount = parse_poisha(note["amount"].as_str().unwrap_or("0"));
            if amount > remaining {
                sqlx::query(
                    "INSERT INTO \"CreditNote\" (\"id\", \"tenantId\", \"amount\", \
                     \"currency\", \"reason\", \"appliedInvoiceId\", \"createdAt\") \
                     VALUES ($1, $2::uuid, $3::numeric, $4, $5, NULL, $6::timestamp)",
                )
                .bind(new_id())
                .bind(tenant_id)
                .bind(fmt_poisha(amount - remaining))
                .bind(note["currency"].as_str().unwrap_or("BDT"))
                .bind(format!("Credit remainder from invoice {number}"))
                .bind(&now)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                credit_applied += remaining;
                remaining = 0;
            } else {
                credit_applied += amount;
                remaining -= amount;
            }
        }
    }
    let mut status = "OPEN";
    if remaining <= 0 {
        let settled = fetch_json_one(
            conn,
            "UPDATE \"Invoice\" SET status = 'PAID'::\"InvoiceStatus\", \
             \"paidAt\" = $1::timestamp, \"updatedAt\" = $1::timestamp \
             WHERE id = $2 AND status = 'OPEN'::\"InvoiceStatus\" RETURNING to_jsonb(id)",
            &[some(&now), some(&invoice_id)],
        )
        .await?;
        if settled.is_some() {
            status = "PAID";
        }
    }
    Ok(json!({
        "id": invoice_id,
        "tenantId": tenant_id,
        "subscriptionId": subscription_id,
        "number": number,
        "status": status,
        "subtotal": poisha_number(subtotal),
        "discount": poisha_number(discount),
        "tax": poisha_number(tax),
        "total": poisha_number(total),
        "paid": 0,
        "credit": poisha_number(credit_applied),
        "remaining": poisha_number(remaining.max(0)),
        "currency": "BDT",
        "kind": kind,
        "notes": notes,
        "lines": line_views,
    }))
}

/// Coupon validate + discount poisha (Node validateCoupon order).
async fn coupon_discount(
    conn: &mut PgConnection,
    code: &str,
    tenant_id: &str,
    plan_id: &str,
    subtotal: i128,
) -> Result<(String, i128), ApiError> {
    let normalized = code.trim().to_uppercase();
    if normalized.is_empty() {
        return Err(bad("Coupon code is required"));
    }
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id, 'type', type::text, \
           'value', value::text, 'planIds', \"planIds\", \
           'maxRedemptions', \"maxRedemptions\", \
           'redeemedCount', \"redeemedCount\", 'isActive', \"isActive\", \
           'expiresAt', to_char(\"expiresAt\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS')) \
         FROM \"Coupon\" WHERE code = $1 LIMIT 1 FOR UPDATE",
        &[some(&normalized)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Coupon code"))?;
    if row["isActive"].as_bool() != Some(true) {
        return Err(bad("This coupon is not active"));
    }
    if let Some(expires) = row["expiresAt"].as_str()
        && expires < wall_now().as_str()
    {
        return Err(bad("This coupon has expired"));
    }
    if let Some(max) = row["maxRedemptions"].as_i64()
        && row["redeemedCount"].as_i64().unwrap_or(0) >= max
    {
        return Err(bad("This coupon has reached its redemption limit"));
    }
    let plan_list: Vec<String> = row["planIds"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if !plan_list.is_empty() && !plan_list.iter().any(|p| p == plan_id) {
        return Err(bad("This coupon does not apply to this plan"));
    }
    let coupon_id = row["id"].as_str().unwrap_or_default().to_string();
    let already = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"CouponRedemption\" \
         WHERE \"couponId\" = $1 AND \"tenantId\"::text = $2::text LIMIT 1",
        &[some(&coupon_id), some(tenant_id)],
    )
    .await?;
    if already.is_some() {
        return Err(conflict("This tenant has already redeemed this coupon"));
    }
    let value_text = row["value"].as_str().unwrap_or("0");
    let discount = if row["type"].as_str() == Some("PERCENT") {
        let (num, scale) = decimal_rational(value_text);
        div_half_up(subtotal * num, 100 * 10i128.pow(scale))
    } else {
        parse_poisha(value_text)
    };
    Ok((coupon_id, discount.clamp(0, subtotal)))
}

/// Shared apply core. `claim_sql`/`claim_binds` transition the
/// quote/request exactly once after the metered seam check.
#[allow(clippy::too_many_arguments)]
async fn apply_plan_change(
    conn: &mut PgConnection,
    tenant_id: &str,
    target: &Target,
    keep_add_on_ids: Option<&[String]>,
    coupon_code: Option<&str>,
    claim_sql: &str,
    claim_binds: &[Option<String>],
    claim_conflict: &str,
    prepared: &crate::metered::Prepared,
) -> Result<Value, ApiError> {
    let now = OffsetDateTime::from_unix_timestamp_nanos(i128::from(prepared.now_ms) * 1_000_000)
        .unwrap_or_else(|_| OffsetDateTime::now_utc());
    let now_wall = wall_of(now);
    // Lock tenant + subscription; snapshot for proration/seam.
    let tenant = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id, 'status', status::text) \
         FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1 FOR UPDATE",
        &[some(tenant_id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Tenant"))?;
    let _ = tenant;
    let sub = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', s.id, 'status', s.status::text, \
           'planVersionId', s.\"planVersionId\", \
           'periodStart', to_char(s.\"currentPeriodStart\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS'), \
           'periodEnd', to_char(s.\"currentPeriodEnd\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS'), \
           'oldPrice', pv.price::text, 'oldCurrency', pv.currency, \
           'oldPlanName', p.name, 'oldPricing', pv.pricing) \
         FROM \"Subscription\" s \
         JOIN \"PlanVersion\" pv ON pv.id = s.\"planVersionId\" \
         JOIN \"Plan\" p ON p.id = pv.\"planId\" \
         WHERE s.\"tenantId\"::text = $1::text LIMIT 1 FOR UPDATE OF s",
        &[some(tenant_id)],
    )
    .await?;
    // Metered close-out verification against locked state,
    // before any write, claim included.
    let mint_usage = {
        let period_end_ms = sub
            .as_ref()
            .and_then(|s| parse_wall(s["periodEnd"].as_str()))
            .map(|t| (t.unix_timestamp_nanos() / 1_000_000) as i64)
            .unwrap_or(0);
        let required_now = match &sub {
            Some(sub) => crate::metered::close_out_required(
                "immediate",
                &sub["oldPricing"],
                sub["status"].as_str().unwrap_or_default(),
                period_end_ms,
                prepared.now_ms,
            ),
            None => false,
        };
        let locked = sub.as_ref().map(|sub| {
            (
                sub["id"].as_str().unwrap_or_default().to_string(),
                sub["planVersionId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                parse_wall(sub["periodStart"].as_str())
                    .map(|t| (t.unix_timestamp_nanos() / 1_000_000) as i64)
                    .unwrap_or(0),
                period_end_ms,
            )
        });
        crate::metered::check_locked(
            Some(prepared),
            required_now,
            locked
                .as_ref()
                .map(|(id, pv, start, end)| (id.as_str(), pv.as_str(), *start, *end)),
        )?
    };
    // Exactly-once claim of the quote/request.
    let claimed = fetch_json_one(conn, claim_sql, claim_binds).await?;
    if claimed.is_none() {
        return Err(conflict(claim_conflict.to_string()));
    }
    let sub_id = sub
        .as_ref()
        .and_then(|s| s["id"].as_str().map(str::to_string));
    // Trial add-on selection: keep listed, end other trial grants.
    let mut kept: Vec<Value> = Vec::new();
    let mut kept_lines: Vec<MintLine> = Vec::new();
    if let (Some(keep), Some(sub_id)) = (keep_add_on_ids, sub_id.as_deref()) {
        let rows = fetch_json(
            conn,
            "SELECT jsonb_build_object('addOnId', sa.\"addOnId\", \
               'confirmedAt', to_char(sa.\"confirmedAt\" AT TIME ZONE 'UTC', \
                 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
               'name', a.name, 'price', a.price::text, 'currency', a.currency) \
             FROM \"SubscriptionAddOn\" sa JOIN \"AddOn\" a ON a.id = sa.\"addOnId\" \
             WHERE sa.\"subscriptionId\" = $1 AND sa.\"trialGranted\" = true \
             AND sa.\"endedAt\" IS NULL ORDER BY sa.\"startedAt\" ASC, sa.id ASC",
            &[some(sub_id)],
        )
        .await?;
        for row in rows {
            let add_on_id = row["addOnId"].as_str().unwrap_or_default().to_string();
            if keep.iter().any(|k| k == &add_on_id) {
                if row["confirmedAt"].is_null() {
                    sqlx::query(
                        "UPDATE \"SubscriptionAddOn\" SET \"confirmedAt\" = $1::timestamp \
                         WHERE \"subscriptionId\" = $2 AND \"addOnId\" = $3 \
                         AND \"confirmedAt\" IS NULL AND \"endedAt\" IS NULL",
                    )
                    .bind(&now_wall)
                    .bind(sub_id)
                    .bind(&add_on_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                }
                let price = parse_poisha(row["price"].as_str().unwrap_or("0"));
                kept.push(json!({
                    "id": add_on_id,
                    "name": row["name"],
                    "price": poisha_number(price),
                    "currency": row["currency"],
                }));
                if price > 0 {
                    kept_lines.push(MintLine {
                        description: format!(
                            "{} add-on — monthly",
                            row["name"].as_str().unwrap_or_default()
                        ),
                        unit_price_poisha: price,
                    });
                }
            } else {
                sqlx::query(
                    "UPDATE \"SubscriptionAddOn\" SET \"endedAt\" = $1::timestamp \
                     WHERE \"subscriptionId\" = $2 AND \"addOnId\" = $3 \
                     AND \"endedAt\" IS NULL",
                )
                .bind(&now_wall)
                .bind(sub_id)
                .bind(&add_on_id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
        }
    }
    // Proration credit for the unused old-plan remainder.
    let mut proration: i128 = 0;
    if let Some(sub) = &sub
        && sub["status"].as_str() != Some("TRIAL")
        && parse_poisha(sub["oldPrice"].as_str().unwrap_or("0")) > 0
        && sub["periodEnd"]
            .as_str()
            .is_some_and(|e| e > now_wall.as_str())
    {
        let start = parse_wall(sub["periodStart"].as_str()).unwrap_or(now);
        let end = parse_wall(sub["periodEnd"].as_str()).unwrap_or(now);
        let total_days = ((end - start).whole_seconds() / 86_400).max(1);
        let unused_days = ((end - now).whole_seconds() / 86_400).max(0);
        proration = div_half_up(
            parse_poisha(sub["oldPrice"].as_str().unwrap_or("0")) * i128::from(unused_days),
            i128::from(total_days),
        );
        if proration > 0 {
            sqlx::query(
                "INSERT INTO \"CreditNote\" (\"id\", \"tenantId\", \"amount\", \"currency\", \
                 \"reason\", \"appliedInvoiceId\", \"createdAt\") VALUES \
                 ($1, $2::uuid, $3::numeric, $4, $5, NULL, $6::timestamp)",
            )
            .bind(new_id())
            .bind(tenant_id)
            .bind(fmt_poisha(proration))
            .bind(sub["oldCurrency"].as_str().unwrap_or("BDT"))
            .bind(format!(
                "Proration credit — plan change from {} to {}",
                sub["oldPlanName"].as_str().unwrap_or_default(),
                target.plan_name
            ))
            .bind(&now_wall)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    let period_end = add_interval(now, interval_of(&target.interval), target.interval_days);
    let period_end_wall = wall_of(period_end);
    // Immediate change from TRIAL to a non-trial plan converts:
    // trial ends now, ACTIVE, fresh period. Trial-plan switch
    // keeps the trial running.
    let converts_trial = sub
        .as_ref()
        .is_some_and(|s| s["status"].as_str() == Some("TRIAL"))
        && target.plan_slug != "trial";
    sqlx::query(
        "UPDATE \"Tenant\" SET \"planVersionId\" = $1, \
         status = CASE WHEN $4 THEN 'ACTIVE'::\"TenantStatus\" ELSE status END, \
         \"trialEndsAt\" = CASE WHEN $4 THEN NULL ELSE \"trialEndsAt\" END, \
         \"graceEndsAt\" = CASE WHEN $4 THEN NULL ELSE \"graceEndsAt\" END, \
         \"suspendedAt\" = CASE WHEN $4 THEN NULL ELSE \"suspendedAt\" END, \
         \"currentPeriodStart\" = CASE WHEN $4 THEN $2::timestamp \
                                      ELSE \"currentPeriodStart\" END, \
         \"currentPeriodEnd\" = CASE WHEN $4 THEN $5::timestamp \
                                    ELSE \"currentPeriodEnd\" END, \
         \"updatedAt\" = $2::timestamp WHERE id::text = $3::text",
    )
    .bind(&target.plan_version_id)
    .bind(&now_wall)
    .bind(tenant_id)
    .bind(converts_trial)
    .bind(&period_end_wall)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let snapshot = json!({
        "features": target.features,
        "limits": target.limits,
        "changedAt": format!("{now_wall}Z"),
    });
    let is_trial = sub
        .as_ref()
        .is_some_and(|s| s["status"].as_str() == Some("TRIAL"))
        && !converts_trial;
    let subscription_id = match &sub_id {
        Some(id) => {
            if is_trial {
                sqlx::query(
                    "UPDATE \"Subscription\" SET \"planVersionId\" = $1, \
                     \"pendingPlanVersionId\" = NULL, \
                     \"pendingPlanEffectiveAt\" = NULL, \
                     \"entitlementsSnapshot\" = $2::jsonb, \
                     \"updatedAt\" = $3::timestamp WHERE id = $4",
                )
                .bind(&target.plan_version_id)
                .bind(snapshot.to_string())
                .bind(&now_wall)
                .bind(id)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            } else {
                sqlx::query(
                    "UPDATE \"Subscription\" SET \"planVersionId\" = $1, \
                     status = CASE WHEN $7 THEN 'ACTIVE'::\"SubscriptionStatus\" \
                                   ELSE status END, \
                     \"trialEndsAt\" = CASE WHEN $7 THEN NULL ELSE \"trialEndsAt\" END, \
                     \"cancelAtPeriodEnd\" = CASE WHEN $7 THEN false \
                                                 ELSE \"cancelAtPeriodEnd\" END, \
                     \"canceledAt\" = CASE WHEN $7 THEN NULL ELSE \"canceledAt\" END, \
                     \"endedAt\" = CASE WHEN $7 THEN NULL ELSE \"endedAt\" END, \
                     \"pendingPlanVersionId\" = NULL, \
                     \"pendingPlanEffectiveAt\" = NULL, \
                     \"currentPeriodStart\" = $2::timestamp, \
                     \"currentPeriodEnd\" = $3::timestamp, \
                     \"entitlementsSnapshot\" = $4::jsonb, \
                     \"updatedAt\" = $5::timestamp WHERE id = $6",
                )
                .bind(&target.plan_version_id)
                .bind(&now_wall)
                .bind(&period_end_wall)
                .bind(snapshot.to_string())
                .bind(&now_wall)
                .bind(id)
                .bind(converts_trial)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
            id.clone()
        }
        None => {
            let id = new_id();
            sqlx::query(
                "INSERT INTO \"Subscription\" (\"id\", \"tenantId\", \"planVersionId\", \
                 \"status\", \"startedAt\", \"currentPeriodStart\", \"currentPeriodEnd\", \
                 \"trialEndsAt\", \"cancelAtPeriodEnd\", \"canceledAt\", \"endedAt\", \
                 \"pendingPlanVersionId\", \"pendingPlanEffectiveAt\", \
                 \"entitlementsSnapshot\", \"freePeriodsRemaining\", \
                 \"createdAt\", \"updatedAt\") VALUES \
                 ($1, $2::uuid, $3, 'ACTIVE'::\"SubscriptionStatus\", \
                 $4::timestamp, $4::timestamp, $5::timestamp, NULL, false, \
                 NULL, NULL, NULL, NULL, $6::jsonb, 0, $4::timestamp, $4::timestamp)",
            )
            .bind(&id)
            .bind(tenant_id)
            .bind(&target.plan_version_id)
            .bind(&now_wall)
            .bind(&period_end_wall)
            .bind(snapshot.to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            id
        }
    };
    // Invoice for the new period (trial switches bill nothing now).
    let mut invoice = Value::Null;
    if !is_trial {
        let mut lines: Vec<MintLine> = Vec::new();
        if target.price_poisha > 0 {
            lines.push(MintLine {
                description: format!("{} subscription — plan change", target.plan_name),
                unit_price_poisha: target.price_poisha,
            });
        }
        lines.extend(kept_lines);
        if !lines.is_empty() {
            let subtotal: i128 = lines.iter().map(|l| l.unit_price_poisha).sum();
            let mut discount: i128 = 0;
            let mut coupon_id: Option<String> = None;
            if let Some(code) = coupon_code {
                let (id, amount) =
                    coupon_discount(conn, code, tenant_id, &target.plan_id, subtotal).await?;
                coupon_id = Some(id);
                discount = amount;
            }
            let metadata = match coupon_code {
                Some(code) => json!({"couponCode": code.trim().to_uppercase()}),
                None => json!({}),
            };
            invoice = mint_invoice(
                conn,
                tenant_id,
                Some(&subscription_id),
                &lines,
                discount,
                &metadata,
                &now_wall,
                &period_end_wall,
                &prepared.tax_rate_text,
                prepared.tax_inclusive,
                &now_wall,
                "SUBSCRIPTION",
                None,
            )
            .await?;
            if let Some(coupon_id) = coupon_id {
                let invoice_id = invoice["id"].as_str().unwrap_or_default().to_string();
                sqlx::query(
                    "INSERT INTO \"CouponRedemption\" \
                     (\"id\", \"couponId\", \"tenantId\", \"invoiceId\", \"createdAt\") \
                     VALUES ($1, $2, $3::uuid, $4, $5::timestamp)",
                )
                .bind(new_id())
                .bind(&coupon_id)
                .bind(tenant_id)
                .bind(&invoice_id)
                .bind(&now_wall)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
                let bumped = fetch_json_one(
                    conn,
                    "UPDATE \"Coupon\" SET \"redeemedCount\" = \"redeemedCount\" + 1, \
                     \"updatedAt\" = $1::timestamp WHERE id = $2 \
                     AND (\"maxRedemptions\" IS NULL \
                       OR \"redeemedCount\" < \"maxRedemptions\") \
                     RETURNING to_jsonb(id)",
                    &[some(&now_wall), some(&coupon_id)],
                )
                .await?;
                if bumped.is_none() {
                    return Err(conflict("This coupon has reached its redemption limit"));
                }
            }
        }
    }
    let mut usage_invoice = Value::Null;
    if mint_usage && let Some(close_out) = &prepared.close_out {
        let lines: Vec<MintLine> = close_out
            .lines
            .iter()
            .map(|line| MintLine {
                description: line.description.clone(),
                unit_price_poisha: line.unit_price_poisha,
            })
            .collect();
        usage_invoice = mint_invoice(
            conn,
            tenant_id,
            None,
            &lines,
            0,
            &close_out.trace,
            &crate::metered::wall_ms(close_out.period_start_ms),
            &now_wall,
            &prepared.tax_rate_text,
            prepared.tax_inclusive,
            &now_wall,
            "METERED",
            Some(&format!(
                "Metered close-out — plan change from {} to {}",
                close_out.old_plan_name, target.plan_name
            )),
        )
        .await?;
    }
    Ok(json!({
        "tenantId": tenant_id,
        "planId": target.plan_id,
        "planVersionId": target.plan_version_id,
        "subscriptionId": subscription_id,
        "prorationCredit": poisha_number(proration),
        "invoice": invoice,
        "usageInvoice": usage_invoice,
        "keptAddOns": kept,
    }))
}

/// POST /api/billing/quotes/tenant/{tenantId} — create a DRAFT quote.
pub async fn create_quote(
    conn: &mut PgConnection,
    tenant_id: &str,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let plan_id_in = body["planId"].as_str().map(str::to_string);
    let version_id_in = body["planVersionId"].as_str().map(str::to_string);
    let version_id = match (&version_id_in, &plan_id_in) {
        (Some(v), _) => v.clone(),
        (None, Some(plan_id)) => {
            let row = fetch_json_one(
                conn,
                "SELECT to_jsonb(id) FROM \"PlanVersion\" WHERE \"planId\" = $1 \
                 AND \"archivedAt\" IS NULL ORDER BY version DESC LIMIT 1",
                &[some(plan_id)],
            )
            .await?;
            match row.as_ref().and_then(Value::as_str) {
                Some(id) => id.to_string(),
                None => return Err(ApiError::not_found("Plan version")),
            }
        }
        (None, None) => return Err(bad("planId or planVersionId is required")),
    };
    let target = fetch_target(conn, &version_id).await?;
    if let Some(plan_id) = &plan_id_in
        && *plan_id != target.plan_id
    {
        return Err(bad("planVersionId does not belong to planId"));
    }
    let pricing = match body.get("pricing") {
        None | Some(Value::Null) => json!({
            "price": poisha_number(target.price_poisha),
            "currency": target.currency,
            "interval": target.interval,
            "intervalDays": target.interval_days,
            "features": target.features,
            "limits": target.limits,
            "pricing": target.pricing,
        }),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => return Err(bad("pricing must be an object")),
    };
    let valid_until = match body["validUntil"].as_str() {
        Some(raw) => {
            let parsed =
                parse_wall(Some(raw)).ok_or_else(|| bad("validUntil must be an ISO date-time"))?;
            if parsed <= OffsetDateTime::now_utc() {
                return Err(bad("validUntil must be in the future"));
            }
            wall_of(parsed)
        }
        None => wall_of(OffsetDateTime::now_utc() + time::Duration::days(14)),
    };
    let note = body["note"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let quote_id = new_id();
    let now = wall_now();
    sqlx::query(
        "INSERT INTO \"Quote\" (\"id\", \"tenantId\", \"planId\", \"planVersionId\", \
         \"pricing\", \"status\", \"validUntil\", \"note\", \"createdById\", \
         \"sentAt\", \"decidedAt\", \"declineReason\", \"createdAt\", \"updatedAt\") \
         VALUES ($1, $2::uuid, $3, $4, $5::jsonb, 'DRAFT', $6::timestamp, $7, \
         $8, NULL, NULL, NULL, $9::timestamp, $9::timestamp)",
    )
    .bind(&quote_id)
    .bind(tenant_id)
    .bind(&target.plan_id)
    .bind(&target.plan_version_id)
    .bind(pricing.to_string())
    .bind(&valid_until)
    .bind(note.as_deref())
    .bind(actor_id)
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    repo::get_quote(conn, &quote_id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// Quote pre-read for metered preparation: status guard first,
/// expiry reported (not marked) so the handler can skip the
/// usage fetch and let the write tx mark EXPIRED.
pub struct QuotePreRead {
    pub tenant_id: String,
    pub plan_version_id: String,
    pub expired: bool,
}

pub async fn quote_pre_read(conn: &mut PgConnection, id: &str) -> Result<QuotePreRead, ApiError> {
    let quote = repo::get_quote(conn, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Quote"))?;
    let status = quote["status"].as_str().unwrap_or_default();
    if status != "SENT" {
        return Err(conflict(if status == "DRAFT" {
            "Only a sent quote can be accepted"
        } else {
            "This quote has already been decided"
        }));
    }
    let expired = quote["validUntil"]
        .as_str()
        .is_some_and(|valid_until| valid_until < format!("{}Z", wall_now()).as_str());
    Ok(QuotePreRead {
        tenant_id: quote["tenantId"].as_str().unwrap_or_default().to_string(),
        plan_version_id: quote["planVersionId"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        expired,
    })
}

/// Request pre-read for metered preparation: status + payment
/// guards before any usage fetch.
pub struct RequestPreRead {
    pub tenant_id: String,
    pub plan_version_id: String,
    pub coupon_present: bool,
}

pub async fn request_pre_read(
    conn: &mut PgConnection,
    id: &str,
    body: &Value,
) -> Result<RequestPreRead, ApiError> {
    let request = fetch_request(conn, id).await?;
    if request["status"].as_str() != Some("PENDING") {
        return Err(conflict(
            "This plan change request has already been decided",
        ));
    }
    if request["paymentStatus"].as_str() == Some("PENDING_APPROVAL") {
        return Err(conflict(
            "Payment not yet approved — the operator must approve the payment first",
        ));
    }
    let coupon_present = body["couponCode"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
        || request["couponCode"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
    Ok(RequestPreRead {
        tenant_id: request["tenantId"].as_str().unwrap_or_default().to_string(),
        plan_version_id: request["targetPlanVersionId"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        coupon_present,
    })
}

/// POST /api/billing/quotes/{id}/accept — SENT claim + plan apply.
pub async fn accept_quote(
    conn: &mut PgConnection,
    id: &str,
    body: &Value,
    prepared: Option<&crate::metered::Prepared>,
) -> Result<Value, ApiError> {
    let quote = repo::get_quote(conn, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Quote"))?;
    let status = quote["status"].as_str().unwrap_or_default();
    if status != "SENT" {
        return Err(conflict(if status == "DRAFT" {
            "Only a sent quote can be accepted"
        } else {
            "This quote has already been decided"
        }));
    }
    if let Some(valid_until) = quote["validUntil"].as_str()
        && valid_until < format!("{}Z", wall_now()).as_str()
    {
        // Expire exactly once, then refuse.
        let _ = fetch_json_one(
            conn,
            "UPDATE \"Quote\" SET status = 'EXPIRED', \"updatedAt\" = $1::timestamp \
             WHERE id = $2 AND status = 'SENT' RETURNING to_jsonb(id)",
            &[some(&wall_now()), some(id)],
        )
        .await?;
        return Err(bad("This quote has expired"));
    }
    let prepared = prepared.ok_or_else(|| {
        conflict(
            "Metered close-out must be prepared before the plan-change transaction — please retry",
        )
    })?;
    let tenant_id = quote["tenantId"].as_str().unwrap_or_default().to_string();
    let version_id = quote["planVersionId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let target = fetch_target(conn, &version_id).await?;
    let keep: Option<Vec<String>> = body["keepAddOnIds"].as_array().map(|a| {
        a.iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect()
    });
    let coupon = body["couponCode"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let now = wall_now();
    let applied = apply_plan_change(
        conn,
        &tenant_id,
        &target,
        keep.as_deref(),
        coupon,
        "UPDATE \"Quote\" SET status = 'ACCEPTED', \
         \"decidedAt\" = $1::timestamp, \"updatedAt\" = $1::timestamp \
         WHERE id = $2 AND status = 'SENT' RETURNING to_jsonb(id)",
        &[some(&now), some(id)],
        "This quote has already been decided",
        prepared,
    )
    .await?;
    let quote = repo::get_quote(conn, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Quote"))?;
    let mut out = applied;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("quote".into(), quote);
    }
    Ok(out)
}

/// POST /api/internal/tenants/{tenantId}/plan-change-requests.
pub async fn create_request(
    conn: &mut PgConnection,
    tenant_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError::not_found("Tenant"));
    }
    let plan_id_in = body["targetPlanId"]
        .as_str()
        .or_else(|| body["planId"].as_str())
        .map(str::to_string);
    let version_id_in = body["targetPlanVersionId"]
        .as_str()
        .or_else(|| body["planVersionId"].as_str())
        .map(str::to_string);
    let version_id = match (&version_id_in, &plan_id_in) {
        (Some(v), _) => v.clone(),
        (None, Some(plan_id)) => {
            let row = fetch_json_one(
                conn,
                "SELECT to_jsonb(id) FROM \"PlanVersion\" WHERE \"planId\" = $1 \
                 AND \"archivedAt\" IS NULL ORDER BY version DESC LIMIT 1",
                &[some(plan_id)],
            )
            .await?;
            match row.as_ref().and_then(Value::as_str) {
                Some(id) => id.to_string(),
                None => return Err(ApiError::not_found("Plan version")),
            }
        }
        (None, None) => return Err(bad("targetPlanId or targetPlanVersionId is required")),
    };
    let target = fetch_target(conn, &version_id).await?;
    if let Some(plan_id) = &plan_id_in
        && *plan_id != target.plan_id
    {
        return Err(bad("targetPlanVersionId does not belong to targetPlanId"));
    }
    let pending = fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"PlanChangeRequest\" \
         WHERE \"tenantId\"::text = $1::text \
         AND status = 'PENDING'::\"PlanChangeRequestStatus\" LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    if pending.is_some() {
        return Err(conflict(
            "This tenant already has a pending plan change request",
        ));
    }
    let requested: Vec<String> = body["requestedAddOnIds"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    // Validate requested add-ons exist (one batch probe).
    if !requested.is_empty() {
        let placeholders = (1..=requested.len())
            .map(|i| format!("${i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT jsonb_build_object('count', count(*)) FROM \"AddOn\" \
             WHERE id IN ({placeholders})"
        );
        let binds: Vec<Option<String>> = requested.iter().map(|i| some(i)).collect();
        let row = fetch_json_one(conn, &sql, &binds)
            .await?
            .unwrap_or_else(|| json!({}));
        if row["count"].as_i64().unwrap_or(0) != requested.len() as i64 {
            return Err(bad("One or more requested add-ons do not exist"));
        }
    }
    let choice_made = body["addOnChoiceMade"]
        .as_bool()
        .unwrap_or(!requested.is_empty());
    let note = body["note"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let coupon = body["couponCode"]
        .as_str()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty());
    if coupon.as_ref().is_some_and(|c| c.chars().count() > 30) {
        return Err(bad(
            "couponCode must be shorter than or equal to 30 characters",
        ));
    }
    let requested_by = body["requestedBy"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let request_id = new_id();
    let now = wall_now();
    sqlx::query(
        "INSERT INTO \"PlanChangeRequest\" (\"id\", \"tenantId\", \"targetPlanId\", \
         \"targetPlanVersionId\", \"status\", \"note\", \"couponCode\", \
         \"requestedAddOnIds\", \"addOnChoiceMade\", \"requestedBy\", \
         \"createdAt\", \"updatedAt\") VALUES \
         ($1, $2::uuid, $3, $4, 'PENDING'::\"PlanChangeRequestStatus\", $5, $6, \
         $7, $8, $9, $10::timestamp, $10::timestamp)",
    )
    .bind(&request_id)
    .bind(tenant_id)
    .bind(&target.plan_id)
    .bind(&target.plan_version_id)
    .bind(note.as_deref())
    .bind(coupon.as_deref())
    .bind(&requested)
    .bind(choice_made)
    .bind(requested_by.as_deref())
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    repo::request_for_tenant(conn, tenant_id, &request_id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))
}

async fn fetch_request(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id, 'tenantId', \"tenantId\"::text, \
           'targetPlanId', \"targetPlanId\", \
           'targetPlanVersionId', \"targetPlanVersionId\", \
           'status', status::text, 'couponCode', \"couponCode\", \
           'paymentStatus', \"paymentStatus\"::text, \
           'paymentProofId', \"paymentProofId\", \
           'addOnChoiceMade', \"addOnChoiceMade\", \
           'requestedAddOnIds', coalesce(to_jsonb(\"requestedAddOnIds\"), '[]'::jsonb)) \
         FROM \"PlanChangeRequest\" WHERE id = $1 LIMIT 1",
        &[some(id)],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Plan change request"))
}

async fn console_row(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let rows = repo::list_requests_for_console(conn, None).await?;
    rows.into_iter()
        .find(|r| r["id"].as_str() == Some(id))
        .ok_or_else(|| ApiError::not_found("Plan change request"))
}

/// POST /api/plan-change-requests/{id}/apply — PENDING claim +
/// plan switch + invoices (metered close-out prepared pre-tx).
pub async fn apply_request(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
    body: &Value,
    prepared: &crate::metered::Prepared,
) -> Result<Value, ApiError> {
    let request = fetch_request(conn, id).await?;
    if request["status"].as_str() != Some("PENDING") {
        return Err(conflict(
            "This plan change request has already been decided",
        ));
    }
    if request["paymentStatus"].as_str() == Some("PENDING_APPROVAL") {
        return Err(conflict(
            "Payment not yet approved — the operator must approve the payment first",
        ));
    }
    let tenant_id = request["tenantId"].as_str().unwrap_or_default().to_string();
    let version_id = request["targetPlanVersionId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let target = fetch_target(conn, &version_id).await?;
    let keep: Option<Vec<String>> = if request["addOnChoiceMade"].as_bool() == Some(true) {
        Some(
            request["requestedAddOnIds"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
        )
    } else {
        body["keepAddOnIds"].as_array().map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
    };
    let coupon_owned = body["couponCode"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            request["couponCode"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });
    let now = wall_now();
    let applied = apply_plan_change(
        conn,
        &tenant_id,
        &target,
        keep.as_deref(),
        coupon_owned.as_deref(),
        "UPDATE \"PlanChangeRequest\" \
         SET status = 'APPLIED'::\"PlanChangeRequestStatus\", \
         \"decidedBy\" = $1, \"decidedAt\" = $2::timestamp, \
         \"updatedAt\" = $2::timestamp \
         WHERE id = $3 AND status = 'PENDING'::\"PlanChangeRequestStatus\" \
         RETURNING to_jsonb(id)",
        &[some(actor_id), some(&now), some(id)],
        "This plan change request has already been decided",
        prepared,
    )
    .await?;
    let row = console_row(conn, id).await?;
    let mut out = applied;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("request".into(), row);
    }
    Ok(out)
}

/// Cast for the paymentStatus column, resolved from the catalog
/// (text vs enum is not pinned in the port evidence).
async fn payment_status_cast(conn: &mut PgConnection) -> Result<String, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('dataType', data_type, 'udt', udt_name) \
         FROM information_schema.columns \
         WHERE table_name = 'PlanChangeRequest' \
         AND column_name = 'paymentStatus' LIMIT 1",
        &[],
    )
    .await?;
    let Some(row) = row else {
        return Ok("::text".to_string());
    };
    if row["dataType"].as_str() == Some("USER-DEFINED") {
        let udt = row["udt"].as_str().unwrap_or_default();
        if !udt.is_empty() && udt.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return Ok(format!("::\"{udt}\""));
        }
    }
    Ok("::text".to_string())
}

/// POST /api/plan-change-requests/{id}/approve-payment — approve
/// the linked/submitted proof exactly once (payment + settle +
/// overpayment credit), then mark the request paid. Applying the
/// plan itself stays the separate apply leg.
pub async fn approve_payment(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let request = fetch_request(conn, id).await?;
    if request["status"].as_str() != Some("PENDING") {
        return Err(conflict(
            "This plan change request has already been decided",
        ));
    }
    if request["paymentStatus"].as_str() == Some("PAID") {
        return Err(conflict("This plan change request is already paid"));
    }
    let tenant_id = request["tenantId"].as_str().unwrap_or_default().to_string();
    let proof_id = body["paymentProofId"]
        .as_str()
        .or_else(|| body["proofId"].as_str())
        .map(str::to_string)
        .or_else(|| request["paymentProofId"].as_str().map(str::to_string));
    let mut payment_view = Value::Null;
    if let Some(proof_id) = &proof_id {
        let proof = fetch_json_one(
            conn,
            "SELECT jsonb_build_object('id', id, 'invoiceId', \"invoiceId\", \
               'tenantId', \"tenantId\"::text, 'methodId', \"methodId\", \
               'amount', amount::text, 'transactionId', \"transactionId\", \
               'status', status::text) \
             FROM \"PaymentProof\" WHERE id = $1 LIMIT 1 FOR UPDATE",
            &[some(proof_id)],
        )
        .await?
        .ok_or_else(|| ApiError::not_found("Payment proof"))?;
        if proof["tenantId"].as_str() != Some(tenant_id.as_str()) {
            return Err(bad("Payment proof does not belong to this tenant"));
        }
        if proof["status"].as_str() != Some("PENDING") {
            return Err(conflict("This payment proof has already been reviewed"));
        }
        let amount = parse_poisha(proof["amount"].as_str().unwrap_or("0"));
        if amount <= 0 {
            return Err(bad("Payment proof amount must be positive"));
        }
        let invoice_id = proof["invoiceId"].as_str().map(str::to_string);
        // Remaining before payment, for overpayment banking.
        let mut remaining_before: Option<i128> = None;
        if let Some(invoice_id) = &invoice_id {
            let inv = fetch_json_one(
                conn,
                "SELECT jsonb_build_object('total', i.total::text, \
                   'paid', COALESCE((SELECT sum(amount) FROM \"Payment\" \
                     WHERE \"invoiceId\" = i.id), 0)::text, \
                   'credit', COALESCE((SELECT sum(amount) FROM \"CreditNote\" \
                     WHERE \"appliedInvoiceId\" = i.id), 0)::text, \
                   'status', i.status::text, 'currency', i.currency) \
                 FROM \"Invoice\" i WHERE i.id = $1 LIMIT 1 FOR UPDATE",
                &[some(invoice_id)],
            )
            .await?
            .ok_or_else(|| ApiError::not_found("Invoice"))?;
            remaining_before = Some(
                (parse_poisha(inv["total"].as_str().unwrap_or("0"))
                    - parse_poisha(inv["paid"].as_str().unwrap_or("0"))
                    - parse_poisha(inv["credit"].as_str().unwrap_or("0")))
                .max(0),
            );
        }
        let now = wall_now();
        let claimed = fetch_json_one(
            conn,
            "UPDATE \"PaymentProof\" \
             SET status = 'APPROVED'::\"PaymentProofStatus\", \
             \"reviewedBy\" = $1, \"reviewedAt\" = $2::timestamp, \
             \"updatedAt\" = $2::timestamp \
             WHERE id = $3 AND status = 'PENDING'::\"PaymentProofStatus\" \
             RETURNING to_jsonb(id)",
            &[some(actor_id), some(&now), some(proof_id)],
        )
        .await?;
        if claimed.is_none() {
            return Err(conflict("This payment proof has already been reviewed"));
        }
        let payment_id = new_id();
        sqlx::query(
            "INSERT INTO \"Payment\" (\"id\", \"invoiceId\", \"tenantId\", \"methodId\", \
             \"proofId\", \"amount\", \"currency\", \"reference\", \"receivedAt\", \
             \"recordedBy\", \"createdAt\") VALUES \
             ($1, $2, $3::uuid, $4, $5, $6::numeric, 'BDT', $7, \
             $8::timestamp, $9, $8::timestamp)",
        )
        .bind(&payment_id)
        .bind(invoice_id.as_deref())
        .bind(&tenant_id)
        .bind(proof["methodId"].as_str())
        .bind(proof_id)
        .bind(fmt_poisha(amount))
        .bind(proof["transactionId"].as_str())
        .bind(&now)
        .bind(actor_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        let mut invoice_status = Value::Null;
        if let (Some(invoice_id), Some(remaining)) = (&invoice_id, remaining_before) {
            if amount >= remaining {
                let settled = fetch_json_one(
                    conn,
                    "UPDATE \"Invoice\" SET status = 'PAID'::\"InvoiceStatus\", \
                     \"paidAt\" = $1::timestamp, \"updatedAt\" = $1::timestamp \
                     WHERE id = $2 AND status = 'OPEN'::\"InvoiceStatus\" \
                     RETURNING to_jsonb(id)",
                    &[some(&now), some(invoice_id)],
                )
                .await?;
                invoice_status = json!(if settled.is_some() { "PAID" } else { "OPEN" });
            }
            if amount > remaining {
                sqlx::query(
                    "INSERT INTO \"CreditNote\" (\"id\", \"tenantId\", \"amount\", \
                     \"currency\", \"reason\", \"appliedInvoiceId\", \"createdAt\") \
                     VALUES ($1, $2::uuid, $3::numeric, 'BDT', $4, NULL, $5::timestamp)",
                )
                .bind(new_id())
                .bind(&tenant_id)
                .bind(fmt_poisha(amount - remaining))
                .bind("Overpayment credit — plan change payment")
                .bind(&now)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
        }
        payment_view = json!({
            "id": payment_id,
            "proofId": proof_id,
            "invoiceId": invoice_id,
            "amount": poisha_number(amount),
            "invoiceStatus": invoice_status,
        });
    }
    let cast = payment_status_cast(conn).await?;
    let now = wall_now();
    let sql = format!(
        "UPDATE \"PlanChangeRequest\" SET \"paymentStatus\" = $1{cast}, \
         \"paymentProofId\" = COALESCE($2, \"paymentProofId\"), \
         \"updatedAt\" = $3::timestamp \
         WHERE id = $4 AND status = 'PENDING'::\"PlanChangeRequestStatus\" \
         AND (\"paymentStatus\" IS NULL OR \"paymentStatus\"::text <> 'PAID') \
         RETURNING to_jsonb(id)"
    );
    let claimed = fetch_json_one(
        conn,
        &sql,
        &[some("PAID"), proof_id.clone(), some(&now), some(id)],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict("This plan change request is already paid"));
    }
    let row = console_row(conn, id).await?;
    Ok(json!({ "request": row, "payment": payment_view }))
}
