//! Paid-invoice effects for internal coupon redemption.
//! Copied pattern from subscriptions/repo_money.rs (private
//! module, wave 14/18; Node billing.money.drizzle whole-ops):
//! settle + purchase/deposit/extension/reactivation, exactly
//! once via conditional claims. Money integer poisha.

use ecomate_core::error::HttpError;
use ecomate_domain::billing::{BillingInterval, add_interval};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, Row};
use time::OffsetDateTime;

use crate::error::ApiError;
use crate::rowjson::{Col, Kind, db_err, new_id, obj_json, wall_now};

use Kind::{D, M, V};

const CREDIT_NOTE: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("amount", M),
    ("currency", V),
    ("reason", V),
    ("appliedInvoiceId", V),
    ("createdAt", D),
];

pub(super) fn not_found(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::not_found(m))
}

/// Exact poisha from DB numeric text (<=2dp stored; extra digits
/// round HALF_UP once, Node text2 parity).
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
    let whole: i128 = whole.parse().unwrap_or(0);
    let mut digits = frac.bytes().map(|b| b.saturating_sub(b'0'));
    let d1 = digits.next().unwrap_or(0) as i128;
    let d2 = digits.next().unwrap_or(0) as i128;
    let d3 = digits.next().unwrap_or(0);
    let mut poisha = whole * 100 + d1 * 10 + d2;
    if d3 >= 5 {
        poisha += 1;
    }
    if neg { -poisha } else { poisha }
}

/// Exact 2dp text from poisha (bind form).
pub fn fmt_poisha(poisha: i128) -> String {
    let sign = if poisha < 0 { "-" } else { "" };
    let abs = poisha.abs();
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

/// Node Number(Decimal) JSON shape from poisha, exact digits.
pub(super) fn num_poisha(poisha: i128) -> Value {
    let text = fmt_poisha(poisha);
    let trimmed = text.trim_end_matches('0').trim_end_matches('.');
    serde_json::from_str(trimmed).unwrap_or(Value::Null)
}

pub(super) type Binds = Vec<Option<String>>;

pub(super) async fn fetch_row(
    conn: &mut PgConnection,
    sql: &str,
    binds: &Binds,
) -> Result<Option<sqlx::postgres::PgRow>, ApiError> {
    let mut q = sqlx::query(AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b.as_deref());
    }
    q.fetch_optional(&mut *conn).await.map_err(db_err)
}

pub(super) async fn fetch_json_row(
    conn: &mut PgConnection,
    sql: &str,
    binds: &Binds,
) -> Result<Option<Value>, ApiError> {
    let mut q = sqlx::query_scalar::<_, Value>(AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b.as_deref());
    }
    q.fetch_optional(&mut *conn).await.map_err(db_err)
}

pub(super) fn s(v: &str) -> Option<String> {
    Some(v.to_string())
}

pub(super) async fn insert_credit_note(
    conn: &mut PgConnection,
    tenant_id: &str,
    amount_poisha: i128,
    currency: &str,
    reason: &str,
    applied_invoice_id: Option<&str>,
) -> Result<Value, ApiError> {
    let sql = format!(
        "INSERT INTO \"CreditNote\" (\"id\",\"tenantId\",\"amount\",\"currency\",\
         \"reason\",\"appliedInvoiceId\",\"createdAt\") VALUES \
         ($1,$2::uuid,$3::numeric,$4,$5,$6,$7::timestamp) RETURNING {} AS j",
        obj_json("", CREDIT_NOTE)
    );
    fetch_json_row(
        conn,
        &sql,
        &vec![
            s(&new_id()),
            s(tenant_id),
            s(&fmt_poisha(amount_poisha)),
            s(currency),
            s(reason),
            applied_invoice_id.map(str::to_string),
            s(&wall_now()),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))
}

#[allow(dead_code)] // number/currency kept for Node shape parity
pub(super) struct InvoiceEffect {
    pub(super) id: String,
    pub(super) tenant_id: String,
    pub(super) number: String,
    pub(super) status: String,
    pub(super) kind: String,
    pub(super) subscription_id: Option<String>,
    pub(super) period_start: Option<OffsetDateTime>,
    pub(super) period_end: Option<OffsetDateTime>,
    pub(super) currency: String,
}

pub(super) fn parse_wall(text: Option<String>) -> Option<OffsetDateTime> {
    let text = text?;
    let normalized = format!("{}Z", text.replace(' ', "T"));
    OffsetDateTime::parse(&normalized, &time::format_description::well_known::Rfc3339).ok()
}

pub(super) fn wall_text(t: OffsetDateTime) -> String {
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

pub(super) async fn invoice_effect(
    conn: &mut PgConnection,
    invoice_id: &str,
    for_update: bool,
) -> Result<Option<InvoiceEffect>, ApiError> {
    let sql = format!(
        "SELECT id,\"tenantId\"::text AS \"tenantId\",number,status::text AS status,kind::text AS kind,\
         \"subscriptionId\",currency,\
         to_char(\"periodStart\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS ps,\
         to_char(\"periodEnd\" AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS pe \
         FROM \"Invoice\" WHERE id = $1 LIMIT 1{}",
        if for_update { " FOR UPDATE" } else { "" }
    );
    let Some(row) = fetch_row(conn, &sql, &vec![s(invoice_id)]).await? else {
        return Ok(None);
    };
    Ok(Some(InvoiceEffect {
        id: row.get("id"),
        tenant_id: row.get("tenantId"),
        number: row.get("number"),
        status: row.get("status"),
        kind: row.get("kind"),
        subscription_id: row.get("subscriptionId"),
        period_start: parse_wall(row.get("ps")),
        period_end: parse_wall(row.get("pe")),
        currency: row.get("currency"),
    }))
}

/// (total, paid, credit, remaining) poisha, remaining clamped >= 0.
pub(super) async fn invoice_balance(
    conn: &mut PgConnection,
    invoice_id: &str,
) -> Result<(i128, i128, i128, i128), ApiError> {
    let row = fetch_row(
        conn,
        "SELECT i.total::text AS total,\
         COALESCE((SELECT sum(amount) FROM \"Payment\" WHERE \"invoiceId\" = i.id),0)::text AS paid,\
         COALESCE((SELECT sum(amount) FROM \"CreditNote\" WHERE \"appliedInvoiceId\" = i.id),0)::text AS credit \
         FROM \"Invoice\" i WHERE i.id = $1 LIMIT 1",
        &vec![s(invoice_id)],
    )
    .await?
    .ok_or_else(|| not_found("Invoice not found"))?;
    let total = parse_poisha(&row.get::<String, _>("total"));
    let paid = parse_poisha(&row.get::<String, _>("paid"));
    let credit = parse_poisha(&row.get::<String, _>("credit"));
    Ok((total, paid, credit, (total - paid - credit).max(0)))
}

/// OPEN + remaining 0 -> PAID conditional claim.
/// Returns (status, transitioned, total, paid, credit).
pub(super) async fn settle_invoice(
    conn: &mut PgConnection,
    invoice_id: &str,
) -> Result<(String, bool, i128, i128, i128), ApiError> {
    let (total, paid, credit, remaining) = invoice_balance(conn, invoice_id).await?;
    let row = fetch_row(
        conn,
        "SELECT status::text AS status FROM \"Invoice\" WHERE id = $1 LIMIT 1",
        &vec![s(invoice_id)],
    )
    .await?
    .ok_or_else(|| not_found("Invoice not found"))?;
    let status: String = row.get("status");
    if status == "OPEN" && remaining <= 0 {
        let now = wall_now();
        let claimed = fetch_row(
            conn,
            "UPDATE \"Invoice\" SET status = 'PAID'::\"InvoiceStatus\", \
             \"paidAt\" = $2::timestamp, \"updatedAt\" = $2::timestamp \
             WHERE id = $1 AND status = 'OPEN'::\"InvoiceStatus\" RETURNING id",
            &vec![s(invoice_id), s(&now)],
        )
        .await?;
        if claimed.is_some() {
            return Ok(("PAID".into(), true, total, paid, credit));
        }
        let fresh = invoice_effect(conn, invoice_id, false).await?;
        let status = fresh.map(|i| i.status).unwrap_or(status);
        return Ok((status, false, total, paid, credit));
    }
    Ok((status, false, total, paid, credit))
}

/// One-time purchase effect claim + LIMIT_INCREASE / RATE_TIER /
/// FEATURE_UNLOCK (Node applyOneTimePurchaseEffectSql).
async fn purchase_effect(
    conn: &mut PgConnection,
    invoice_id: &str,
) -> Result<Option<Value>, ApiError> {
    let Some(p) = fetch_row(
        conn,
        "SELECT id,\"tenantId\"::text AS \"tenantId\",\"subscriptionId\",type::text AS type,\"feeKey\",effect,\
         status::text AS status FROM \"TenantPurchase\" WHERE \"invoiceId\" = $1 LIMIT 1",
        &vec![s(invoice_id)],
    )
    .await?
    else {
        return Ok(None);
    };
    let status: String = p.get("status");
    if status != "PENDING" && status != "PAID" {
        return Ok(None);
    }
    let purchase_id: String = p.get("id");
    let tenant_id: String = p.get("tenantId");
    let subscription_id: Option<String> = p.get("subscriptionId");
    let ty: String = p.get("type");
    let fee_key: String = p.get("feeKey");
    let effect: Value = p.get::<Option<Value>, _>("effect").unwrap_or(json!({}));
    let now = wall_now();
    let claimed = fetch_row(
        conn,
        "UPDATE \"TenantPurchase\" SET status = 'APPLIED'::\"PurchaseStatus\", \
         \"appliedAt\" = $2::timestamp, \"updatedAt\" = $2::timestamp \
         WHERE id = $1 AND status IN ('PENDING'::\"PurchaseStatus\",'PAID'::\"PurchaseStatus\") \
         RETURNING id",
        &vec![s(&purchase_id), s(&now)],
    )
    .await?;
    if claimed.is_none() {
        return Ok(None);
    }
    let note = format!("one-time purchase {fee_key}");
    if ty == "LIMIT_INCREASE"
        && let Some(sub_id) = &subscription_id
    {
        let plan_limits = fetch_row(
            conn,
            "SELECT pv.limits FROM \"Subscription\" s \
             JOIN \"PlanVersion\" pv ON pv.id = s.\"planVersionId\" WHERE s.id = $1 LIMIT 1",
            &vec![s(sub_id)],
        )
        .await?
        .and_then(|r| r.get::<Option<Value>, _>("limits"))
        .unwrap_or(json!({}));
        if let Some(limits) = effect.get("limits").and_then(Value::as_object) {
            for (key, delta_raw) in limits {
                let Some(delta) = delta_raw.as_i64().filter(|d| *d > 0) else {
                    continue;
                };
                let existing = fetch_row(
                    conn,
                    "SELECT value FROM \"TenantLimitOverride\" \
                     WHERE \"tenantId\"::text = $1::text AND key = $2 LIMIT 1",
                    &vec![s(&tenant_id), s(key)],
                )
                .await?;
                let effective = match existing {
                    Some(r) => Some(r.get::<i64, _>("value")),
                    None => plan_limits
                        .get(key)
                        .and_then(Value::as_f64)
                        .filter(|v| v.is_finite())
                        .map(|v| v.floor() as i64),
                };
                let Some(effective) = effective else { continue };
                fetch_row(
                    conn,
                    "INSERT INTO \"TenantLimitOverride\" (\"id\",\"tenantId\",\"key\",\"value\",\
                     \"note\",\"createdAt\",\"updatedAt\") VALUES \
                     ($1,$2::uuid,$3,$4::bigint,$5,$6::timestamp,$6::timestamp) \
                     ON CONFLICT (\"tenantId\",\"key\") DO UPDATE SET \
                     value = EXCLUDED.value, note = EXCLUDED.note, \
                     \"updatedAt\" = EXCLUDED.\"updatedAt\" RETURNING id",
                    &vec![
                        s(&new_id()),
                        s(&tenant_id),
                        s(key),
                        s(&(effective + delta).to_string()),
                        s(&note),
                        s(&wall_now()),
                    ],
                )
                .await?;
            }
        }
    }
    if ty == "RATE_TIER"
        && let Some(rate) = effect.get("perOrderRate").and_then(Value::as_f64)
        && rate.is_finite()
        && rate >= 0.0
    {
        // Decimal(12,4) exact text from shortest round-trip repr.
        let rate_text = format!("{rate:.4}");
        fetch_row(
            conn,
            "INSERT INTO \"TenantPricingOverride\" (\"id\",\"tenantId\",\"key\",\"value\",\
             \"note\",\"createdAt\",\"updatedAt\") VALUES \
             ($1,$2::uuid,'per_order_rate',$3::numeric,$4,$5::timestamp,$5::timestamp) \
             ON CONFLICT (\"tenantId\",\"key\") DO UPDATE SET \
             value = EXCLUDED.value, note = EXCLUDED.note, \
             \"updatedAt\" = EXCLUDED.\"updatedAt\" RETURNING id",
            &vec![
                s(&new_id()),
                s(&tenant_id),
                s(&rate_text),
                s(&note),
                s(&wall_now()),
            ],
        )
        .await?;
    }
    if ty == "FEATURE_UNLOCK"
        && let Some(sub_id) = &subscription_id
    {
        let features: Vec<String> = effect
            .get("features")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if !features.is_empty()
            && let Some(sub) = fetch_row(
                conn,
                "SELECT \"entitlementsSnapshot\" FROM \"Subscription\" \
                 WHERE id = $1 LIMIT 1 FOR UPDATE",
                &vec![s(sub_id)],
            )
            .await?
        {
            let mut snapshot = sub
                .get::<Option<Value>, _>("entitlementsSnapshot")
                .unwrap_or(json!({}));
            let mut merged: Vec<String> = snapshot
                .get("features")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            for f in features {
                if !merged.contains(&f) {
                    merged.push(f);
                }
            }
            if let Some(obj) = snapshot.as_object_mut() {
                obj.insert("features".into(), json!(merged));
                obj.insert("changedAt".into(), json!(format!("{}Z", wall_now())));
            }
            fetch_row(
                conn,
                "UPDATE \"Subscription\" SET \"entitlementsSnapshot\" = $1::jsonb, \
                 \"updatedAt\" = $2::timestamp WHERE id = $3 RETURNING id",
                &vec![s(&snapshot.to_string()), s(&wall_now()), s(sub_id)],
            )
            .await?;
        }
    }
    Ok(Some(json!({ "id": purchase_id, "type": ty })))
}

/// Trusted-deposit apply on PAID transition (exactly-once flag).
pub(super) async fn apply_paid_deposit(
    conn: &mut PgConnection,
    invoice_id: &str,
) -> Result<(), ApiError> {
    let Some(row) = fetch_row(
        conn,
        "SELECT \"tenantId\"::text AS \"tenantId\",status::text AS status,metadata FROM \"Invoice\" \
         WHERE id = $1 LIMIT 1 FOR UPDATE",
        &vec![s(invoice_id)],
    )
    .await?
    else {
        return Ok(());
    };
    let meta = row.get::<Option<Value>, _>("metadata").unwrap_or(json!({}));
    let amount = meta
        .get("trustedDepositAmount")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| parse_poisha(&format!("{v}")))
        .unwrap_or(0);
    if amount <= 0
        || meta.get("trustedDepositAppliedAt").is_some()
        || row.get::<String, _>("status") != "PAID"
    {
        return Ok(());
    }
    let tenant_id: String = row.get("tenantId");
    fetch_row(
        conn,
        "UPDATE \"Invoice\" SET metadata = metadata || \
         jsonb_build_object('trustedDepositAppliedAt', $1::text), \
         \"updatedAt\" = $2::timestamp WHERE id = $3 RETURNING id",
        &vec![
            s(&format!("{}Z", wall_now())),
            s(&wall_now()),
            s(invoice_id),
        ],
    )
    .await?;
    fetch_row(
        conn,
        "UPDATE \"PostpaidGrant\" SET \"depositHeldAmount\" = \
         \"depositHeldAmount\" + $1::numeric, \"updatedAt\" = $2::timestamp \
         WHERE \"tenantId\"::text = $3::text AND metric = '*' RETURNING id",
        &vec![s(&fmt_poisha(amount)), s(&wall_now()), s(&tenant_id)],
    )
    .await?;
    Ok(())
}

#[allow(dead_code)] // purchase/reactivated surfaced to future callers
pub(super) struct PaidEffects {
    pub(super) purchase_applied: Option<Value>,
    pub(super) extended_end: Option<OffsetDateTime>,
    pub(super) reactivated: bool,
}

/// Paid effects: purchase, deposit, extension, reactivation,
/// TOPUP email/SMS lot credit (exactly-once PENDING claim).
pub(super) async fn paid_effects(
    conn: &mut PgConnection,
    invoice: &InvoiceEffect,
    transitioned: bool,
) -> Result<PaidEffects, ApiError> {
    let purchase_applied = purchase_effect(conn, &invoice.id).await?;
    if invoice.kind == "TOPUP" {
        super::topup::credit_paid_topup(conn, &invoice.id, &invoice.number).await?;
    }
    if transitioned {
        apply_paid_deposit(conn, &invoice.id).await?;
    }
    let now = OffsetDateTime::now_utc();
    let mut extended: Option<(OffsetDateTime, OffsetDateTime)> = None;
    if transitioned
        && invoice.kind != "ONE_TIME"
        && invoice.kind != "TOPUP"
        && let Some(sub_id) = &invoice.subscription_id
        && let Some(sub) = fetch_row(
            conn,
            "SELECT to_char(s.\"currentPeriodEnd\" AT TIME ZONE 'UTC',\
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS') AS cpe, pv.interval::text AS interval, \
             pv.\"intervalDays\", to_jsonb(pv.features), pv.limits FROM \"Subscription\" s \
             JOIN \"PlanVersion\" pv ON pv.id = s.\"planVersionId\" \
             WHERE s.id = $1 LIMIT 1 FOR UPDATE OF s",
            &vec![s(sub_id)],
        )
        .await?
    {
        let current_end = parse_wall(sub.get("cpe")).unwrap_or(now);
        let interval = match sub.get::<String, _>("interval").as_str() {
            "YEARLY" => BillingInterval::Yearly,
            "CUSTOM" => BillingInterval::Custom,
            "ONE_TIME" => BillingInterval::OneTime,
            _ => BillingInterval::Monthly,
        };
        let interval_days: Option<i64> = sub.get("intervalDays");
        let (period_start, period_end) = if invoice.kind == "METERED" {
            let anchor = invoice.period_end.unwrap_or(current_end);
            let start = anchor.max(current_end);
            (start, add_interval(start, interval, interval_days))
        } else {
            let start = invoice.period_start.unwrap_or_else(|| current_end.max(now));
            let end = invoice
                .period_end
                .unwrap_or_else(|| add_interval(start, interval, interval_days));
            (start, end)
        };
        let snapshot = json!({
            "features": sub.get::<Option<Value>, _>("features"),
            "limits": sub.get::<Option<Value>, _>("limits"),
            "changedAt": format!("{}Z", wall_now()),
        });
        fetch_row(
            conn,
            "UPDATE \"Subscription\" SET status = 'ACTIVE'::\"SubscriptionStatus\", \
             \"currentPeriodStart\" = $1::timestamp, \"currentPeriodEnd\" = $2::timestamp, \
             \"trialEndsAt\" = NULL, \"cancelAtPeriodEnd\" = false, \"canceledAt\" = NULL, \
             \"endedAt\" = NULL, \"entitlementsSnapshot\" = $3::jsonb, \
             \"updatedAt\" = $4::timestamp WHERE id = $5 RETURNING id",
            &vec![
                s(&wall_text(period_start)),
                s(&wall_text(period_end)),
                s(&snapshot.to_string()),
                s(&wall_now()),
                s(sub_id),
            ],
        )
        .await?;
        extended = Some((period_start, period_end));
    }
    let mut reactivated = false;
    if let Some((start, end)) = extended
        && let Some(tenant) = fetch_row(
            conn,
            "SELECT status::text AS status FROM \"Tenant\" WHERE id = $1 LIMIT 1",
            &vec![s(&invoice.tenant_id)],
        )
        .await?
    {
        let status: String = tenant.get("status");
        if ["PAST_DUE", "PAYMENT_PENDING", "SUSPENDED", "TRIAL"].contains(&status.as_str()) {
            fetch_row(
                conn,
                "UPDATE \"Tenant\" SET status = 'ACTIVE'::\"TenantStatus\", \
                 \"graceEndsAt\" = NULL, \"suspendedAt\" = NULL, \"trialEndsAt\" = NULL, \
                 \"currentPeriodStart\" = $1::timestamp, \"currentPeriodEnd\" = $2::timestamp, \
                 \"updatedAt\" = $3::timestamp WHERE id = $4 RETURNING id",
                &vec![
                    s(&wall_text(start)),
                    s(&wall_text(end)),
                    s(&wall_now()),
                    s(&invoice.tenant_id),
                ],
            )
            .await?;
            reactivated = true;
        }
    }
    Ok(PaidEffects {
        purchase_applied,
        extended_end: extended.map(|(_, e)| e),
        reactivated,
    })
}
