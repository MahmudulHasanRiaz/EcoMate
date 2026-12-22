//! Billing money cascades (wave 14 lane A). Node evidence:
//! `billing.money.drizzle.ts` whole-ops (approveProof,
//! createCreditNote open/applied, approve refund/deposit) +
//! `billing.writes.drizzle.ts` (reject proof/refund/deposit,
//! grant/revoke postpaid), main line. Every operation is one
//! platform tx (state.write), conditional PENDING/active claims
//! are the exactly-once guards, money is integer poisha end to
//! end (DB numeric text parsed exactly, never f64 arithmetic;
//! JSON numbers only where Node returned Number(Decimal)).
//! TOPUP invoices stay honest 501: email/SMS top-up credit legs
//! need settings snapshots this lane does not wire — the check
//! runs before any claim, so nothing is half-applied.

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
const GRANT: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("metric", V),
    ("grantedById", V),
    ("reason", V),
    ("revokedAt", D),
    ("revokedById", V),
    ("depositHeldAmount", M),
    ("peakMonthlyAmount", M),
    ("createdAt", D),
    ("updatedAt", D),
];
const REFUND: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("subscriptionId", V),
    ("invoiceId", V),
    ("amount", M),
    ("currency", V),
    ("reason", V),
    ("status", V),
    ("reviewedById", V),
    ("rejectionReason", V),
    ("decidedAt", D),
    ("createdAt", D),
    ("updatedAt", D),
];
const DEPOSIT: &[Col] = &[
    ("id", V),
    ("tenantId", V),
    ("amount", M),
    ("currency", V),
    ("methodId", V),
    ("transactionId", V),
    ("status", V),
    ("reviewedById", V),
    ("rejectionReason", V),
    ("decidedAt", D),
    ("creditNoteId", V),
    ("createdAt", D),
    ("updatedAt", D),
];

pub(super) fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}
pub(super) fn not_found(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::not_found(m))
}
pub(super) fn conflict(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(m))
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

/// POST /api/billing/proofs/{id}/reject — conditional claim.
pub async fn reject_proof(
    conn: &mut PgConnection,
    id: &str,
    reason: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let row = fetch_row(
        conn,
        "SELECT \"tenantId\"::text AS \"tenantId\",\"invoiceId\",status::text AS status \
         FROM \"PaymentProof\" WHERE id = $1 LIMIT 1 FOR UPDATE",
        &vec![s(id)],
    )
    .await?
    .ok_or_else(|| not_found("Payment proof not found"))?;
    let _ = row;
    let now = wall_now();
    let claimed = fetch_row(
        conn,
        "UPDATE \"PaymentProof\" SET status = 'REJECTED'::\"PaymentProofStatus\", \
         \"reviewedBy\" = $2, \"reviewedAt\" = $3::timestamp, \
         \"rejectionReason\" = $4, \"updatedAt\" = $3::timestamp \
         WHERE id = $1 AND status = 'PENDING'::\"PaymentProofStatus\" RETURNING id",
        &vec![s(id), s(actor_id), s(&now), s(reason)],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict("This payment proof was already reviewed"));
    }
    Ok(json!({ "proofId": id, "status": "REJECTED" }))
}

/// Invoice snapshot needed by settle + paid effects.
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
                     WHERE \"tenantId\" = $1 AND key = $2 LIMIT 1",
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
         WHERE \"tenantId\" = $3 AND metric = '*' RETURNING id",
        &vec![s(&fmt_poisha(amount)), s(&wall_now()), s(&tenant_id)],
    )
    .await?;
    Ok(())
}

pub(super) struct PaidEffects {
    pub(super) purchase_applied: Option<Value>,
    pub(super) extended_end: Option<OffsetDateTime>,
    pub(super) reactivated: bool,
}

/// Paid effects: purchase, deposit, extension, reactivation.
/// TOPUP never reaches here (501 gate before claim).
pub(super) async fn paid_effects(
    conn: &mut PgConnection,
    invoice: &InvoiceEffect,
    transitioned: bool,
) -> Result<PaidEffects, ApiError> {
    let purchase_applied = purchase_effect(conn, &invoice.id).await?;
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
             pv.\"intervalDays\", pv.features, pv.limits FROM \"Subscription\" s \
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

/// POST /api/billing/proofs/{id}/approve — claim + payment +
/// settle + paid effects + overpayment credit, one tx.
pub async fn approve_proof(
    conn: &mut PgConnection,
    id: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let proof = fetch_row(
        conn,
        "SELECT p.\"invoiceId\",p.\"tenantId\"::text AS \"tenantId\",p.\"methodId\",p.amount::text AS amount,\
         p.\"transactionId\",p.status::text AS status \
         FROM \"PaymentProof\" p WHERE p.id = $1 LIMIT 1",
        &vec![s(id)],
    )
    .await?
    .ok_or_else(|| not_found("Payment proof not found"))?;
    if proof.get::<String, _>("status") != "PENDING" {
        return Err(conflict("This payment proof was already reviewed"));
    }
    let invoice_id: String = proof.get("invoiceId");
    let tenant_id: String = proof.get("tenantId");
    let method_id: Option<String> = proof.get("methodId");
    let transaction_id: Option<String> = proof.get("transactionId");
    let proof_poisha = parse_poisha(&proof.get::<String, _>("amount"));
    // TOPUP gate before claim: top-up credit legs not wired.
    let invoice = invoice_effect(conn, &invoice_id, true)
        .await?
        .ok_or_else(|| not_found("Invoice not found"))?;
    if invoice.kind == "TOPUP" {
        return Err(ApiError::not_ported(
            "TOPUP invoice proof approval (email/SMS credit legs)",
        ));
    }
    if let (Some(mid), Some(tid)) = (&method_id, &transaction_id) {
        let dup = fetch_row(
            conn,
            "SELECT id FROM \"PaymentProof\" WHERE id <> $1 AND \"methodId\" = $2 \
             AND \"transactionId\" = $3 AND status = 'APPROVED'::\"PaymentProofStatus\" LIMIT 1",
            &vec![s(id), s(mid), s(tid)],
        )
        .await?;
        if dup.is_some() {
            return Err(conflict(
                "This transaction id was already used for another approved payment",
            ));
        }
    }
    let now = wall_now();
    let claimed = fetch_row(
        conn,
        "UPDATE \"PaymentProof\" SET status = 'APPROVED'::\"PaymentProofStatus\", \
         \"reviewedBy\" = $2, \"reviewedAt\" = $3::timestamp, \"rejectionReason\" = NULL, \
         \"updatedAt\" = $3::timestamp WHERE id = $1 \
         AND status = 'PENDING'::\"PaymentProofStatus\" RETURNING id",
        &vec![s(id), s(actor_id), s(&now)],
    )
    .await?;
    if claimed.is_none() {
        return Err(conflict("This payment proof was already reviewed"));
    }
    let invoice_was_paid = invoice.status == "PAID";
    let (_, _, _, due) = invoice_balance(conn, &invoice_id).await?;
    let applied = proof_poisha.min(due);
    let excess = proof_poisha - applied;
    let payment_id = new_id();
    fetch_row(
        conn,
        "INSERT INTO \"Payment\" (\"id\",\"invoiceId\",\"tenantId\",\"methodId\",\"proofId\",\
         \"amount\",\"currency\",\"reference\",\"receivedAt\",\"recordedBy\",\"createdAt\") \
         VALUES ($1,$2,$3::uuid,$4,$5,$6::numeric,$7,$8,$9::timestamp,$10,$9::timestamp) \
         RETURNING id",
        &vec![
            s(&payment_id),
            s(&invoice_id),
            s(&tenant_id),
            method_id.clone(),
            s(id),
            s(&fmt_poisha(applied)),
            s(&invoice.currency),
            transaction_id.clone(),
            s(&now),
            s(actor_id),
        ],
    )
    .await?;
    let (status, _transitioned, total, paid, _credit) = settle_invoice(conn, &invoice_id).await?;
    let effects = if status == "PAID" {
        Some(paid_effects(conn, &invoice, !invoice_was_paid).await?)
    } else {
        None
    };
    if excess > 0 {
        insert_credit_note(
            conn,
            &tenant_id,
            excess,
            &invoice.currency,
            &format!("Overpayment on invoice {}", invoice.number),
            None,
        )
        .await?;
    }
    Ok(json!({
        "warmup": Value::Null,
        "proofId": id,
        "invoiceId": invoice_id,
        "paymentId": payment_id,
        "paidAmount": num_poisha(paid),
        "appliedAmount": num_poisha(applied),
        "invoiceTotal": num_poisha(total),
        "invoiceStatus": status,
        "overpaymentCredit": num_poisha(excess),
        "reactivated": effects.as_ref().is_some_and(|e| e.reactivated),
        "currentPeriodEnd": effects.as_ref().and_then(|e| e.extended_end)
            .map(|t| format!("{}Z", wall_text(t))),
        "purchaseApplied": effects.and_then(|e| e.purchase_applied),
    }))
}

/// POST /api/billing/credit-notes — open mint or applied settle.
pub async fn create_credit_note(
    conn: &mut PgConnection,
    tenant_id: &str,
    amount_poisha: i128,
    currency: &str,
    reason: &str,
    applied_invoice_id: Option<&str>,
) -> Result<Value, ApiError> {
    let tenant = fetch_row(
        conn,
        "SELECT id,name,slug FROM \"Tenant\" WHERE id = $1 LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?
    .ok_or_else(|| not_found("Tenant not found"))?;
    let tenant_json = json!({
        "id": tenant.get::<String, _>("id"),
        "name": tenant.get::<String, _>("name"),
        "slug": tenant.get::<String, _>("slug"),
    });
    let Some(invoice_id) = applied_invoice_id else {
        // Open branch: tenant FOR UPDATE serialises mints (Node).
        fetch_row(
            conn,
            "SELECT id FROM \"Tenant\" WHERE id = $1 LIMIT 1 FOR UPDATE",
            &vec![s(tenant_id)],
        )
        .await?;
        let mut note =
            insert_credit_note(conn, tenant_id, amount_poisha, currency, reason, None).await?;
        if let Some(obj) = note.as_object_mut() {
            obj.insert("tenant".into(), tenant_json);
            obj.insert("appliedInvoice".into(), Value::Null);
        }
        return Ok(note);
    };
    let invoice = invoice_effect(conn, invoice_id, true)
        .await?
        .ok_or_else(|| not_found("Invoice not found"))?;
    if invoice.tenant_id != tenant_id {
        return Err(bad("The invoice does not belong to this tenant"));
    }
    if invoice.kind == "TOPUP" {
        return Err(ApiError::not_ported(
            "credit note applied to TOPUP invoice (email/SMS credit legs)",
        ));
    }
    let was_open = invoice.status == "OPEN";
    let mut note = insert_credit_note(
        conn,
        tenant_id,
        amount_poisha,
        currency,
        reason,
        Some(invoice_id),
    )
    .await?;
    if let Some(obj) = note.as_object_mut() {
        obj.insert("tenant".into(), tenant_json);
        obj.insert(
            "appliedInvoice".into(),
            json!({ "id": invoice.id, "number": invoice.number }),
        );
    }
    let (status, _transitioned, ..) = settle_invoice(conn, invoice_id).await?;
    if status == "PAID" {
        paid_effects(conn, &invoice, was_open).await?;
    }
    Ok(note)
}

/// POST /api/billing/enforcement/postpaid/grant
pub async fn grant_postpaid(
    conn: &mut PgConnection,
    tenant_id: &str,
    metric: &str,
    actor_id: &str,
    reason: Option<&str>,
) -> Result<Value, ApiError> {
    let tenant = fetch_row(
        conn,
        "SELECT id FROM \"Tenant\" WHERE id = $1 LIMIT 1",
        &vec![s(tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(not_found("Tenant not found"));
    }
    let prior = fetch_row(
        conn,
        "SELECT id,(\"revokedAt\" IS NULL) AS active FROM \"PostpaidGrant\" \
         WHERE \"tenantId\" = $1 AND metric = $2 LIMIT 1 FOR UPDATE",
        &vec![s(tenant_id), s(metric)],
    )
    .await?;
    if let Some(prior) = prior {
        if prior.get::<bool, _>("active") {
            return Err(conflict(format!(
                "Tenant already has an active postpaid grant for \"{metric}\""
            )));
        }
        let prior_id: String = prior.get("id");
        let sql = format!(
            "UPDATE \"PostpaidGrant\" SET \"revokedAt\" = NULL, \"revokedById\" = NULL, \
             \"grantedById\" = COALESCE($1,\"grantedById\"), \
             reason = COALESCE($2,reason), \"updatedAt\" = $3::timestamp \
             WHERE id = $4 AND \"revokedAt\" IS NOT NULL RETURNING {} AS j",
            obj_json("", GRANT)
        );
        return fetch_json_row(
            conn,
            &sql,
            &vec![
                s(actor_id),
                reason.map(str::to_string),
                s(&wall_now()),
                s(&prior_id),
            ],
        )
        .await?
        .ok_or_else(|| {
            conflict(format!(
                "Tenant already has an active postpaid grant for \"{metric}\""
            ))
        });
    }
    let now = wall_now();
    let sql = format!(
        "INSERT INTO \"PostpaidGrant\" (\"id\",\"tenantId\",\"metric\",\"grantedById\",\
         \"reason\",\"revokedAt\",\"revokedById\",\"depositHeldAmount\",\
         \"peakMonthlyAmount\",\"createdAt\",\"updatedAt\") VALUES \
         ($1,$2::uuid,$3,$4,$5,NULL,NULL,0,0,$6::timestamp,$6::timestamp) \
         ON CONFLICT (\"tenantId\",metric) DO NOTHING RETURNING {} AS j",
        obj_json("", GRANT)
    );
    fetch_json_row(
        conn,
        &sql,
        &vec![
            s(&new_id()),
            s(tenant_id),
            s(metric),
            s(actor_id),
            reason.map(str::to_string),
            s(&now),
        ],
    )
    .await?
    .ok_or_else(|| {
        conflict(format!(
            "Tenant already has an active postpaid grant for \"{metric}\""
        ))
    })
}

/// POST /api/billing/enforcement/postpaid/revoke
pub async fn revoke_postpaid(
    conn: &mut PgConnection,
    tenant_id: &str,
    metric: &str,
    actor_id: &str,
) -> Result<Value, ApiError> {
    let grant = fetch_row(
        conn,
        "SELECT id,(\"revokedAt\" IS NULL) AS active FROM \"PostpaidGrant\" \
         WHERE \"tenantId\" = $1 AND metric = $2 LIMIT 1 FOR UPDATE",
        &vec![s(tenant_id), s(metric)],
    )
    .await?;
    let Some(grant) = grant.filter(|g| g.get::<bool, _>("active")) else {
        return Err(not_found(format!(
            "No active postpaid grant for \"{metric}\" on this tenant"
        )));
    };
    let grant_id: String = grant.get("id");
    let sql = format!(
        "UPDATE \"PostpaidGrant\" SET \"revokedAt\" = $1::timestamp, \
         \"revokedById\" = $2, \"updatedAt\" = $1::timestamp \
         WHERE id = $3 AND \"revokedAt\" IS NULL RETURNING {} AS j",
        obj_json("", GRANT)
    );
    fetch_json_row(conn, &sql, &vec![s(&wall_now()), s(actor_id), s(&grant_id)])
        .await?
        .ok_or_else(|| {
            not_found(format!(
                "No active postpaid grant for \"{metric}\" on this tenant"
            ))
        })
}

#[allow(clippy::too_many_arguments)]
async fn review_claim(
    conn: &mut PgConnection,
    table: &str,
    specs: &[Col],
    id: &str,
    decision: &str,
    actor_id: &str,
    rejection_reason: Option<&str>,
    not_found_msg: &str,
    decided_msg: &str,
) -> Result<(Value, String, i128, String), ApiError> {
    let sql = format!(
        "SELECT \"tenantId\"::text AS \"tenantId\",amount::text AS amount,currency,status::text AS status \
         FROM \"{table}\" WHERE id = $1 LIMIT 1 FOR UPDATE"
    );
    let row = fetch_row(conn, &sql, &vec![s(id)])
        .await?
        .ok_or_else(|| not_found(not_found_msg.to_string()))?;
    if row.get::<String, _>("status") != "PENDING" {
        return Err(conflict(decided_msg.to_string()));
    }
    if decision == "REJECTED" && rejection_reason.is_none_or(|r| r.trim().is_empty()) {
        return Err(bad("A rejection reason is required"));
    }
    let tenant_id: String = row.get("tenantId");
    let amount = parse_poisha(&row.get::<String, _>("amount"));
    let currency: String = row.get("currency");
    let now = wall_now();
    let sql = if decision == "APPROVED" {
        format!(
            "UPDATE \"{table}\" SET status = 'APPROVED', \"reviewedById\" = $2, \
             \"decidedAt\" = $3::timestamp, \"updatedAt\" = $3::timestamp \
             WHERE id = $1 AND status = 'PENDING' RETURNING {} AS j",
            obj_json("", specs)
        )
    } else {
        format!(
            "UPDATE \"{table}\" SET status = 'REJECTED', \"reviewedById\" = $2, \
             \"decidedAt\" = $3::timestamp, \"rejectionReason\" = $4, \
             \"updatedAt\" = $3::timestamp WHERE id = $1 AND status = 'PENDING' \
             RETURNING {} AS j",
            obj_json("", specs)
        )
    };
    let mut binds = vec![s(id), s(actor_id), s(&now)];
    if decision == "REJECTED" {
        binds.push(s(rejection_reason.unwrap_or_default().trim()));
    }
    let claimed = fetch_json_row(conn, &sql, &binds)
        .await?
        .ok_or_else(|| conflict(decided_msg.to_string()))?;
    Ok((claimed, tenant_id, amount, currency))
}

/// POST /api/billing/enforcement/refunds/{id}/review
pub async fn review_refund(
    conn: &mut PgConnection,
    id: &str,
    decision: &str,
    actor_id: &str,
    rejection_reason: Option<&str>,
) -> Result<Value, ApiError> {
    let (request, tenant_id, amount, currency) = review_claim(
        conn,
        "RefundRequest",
        REFUND,
        id,
        decision,
        actor_id,
        rejection_reason,
        "Refund request not found",
        "This refund request has already been decided",
    )
    .await?;
    if decision != "APPROVED" {
        return Ok(json!({ "request": request, "creditNote": Value::Null }));
    }
    let credit_note = insert_credit_note(
        conn,
        &tenant_id,
        amount,
        &currency,
        &format!("Refund approved (request {id})"),
        None,
    )
    .await?;
    Ok(json!({ "request": request, "creditNote": credit_note }))
}

/// POST /api/billing/enforcement/deposits/{id}/review
pub async fn review_deposit(
    conn: &mut PgConnection,
    id: &str,
    decision: &str,
    actor_id: &str,
    rejection_reason: Option<&str>,
) -> Result<Value, ApiError> {
    let (deposit, tenant_id, amount, currency) = review_claim(
        conn,
        "PrepaidDeposit",
        DEPOSIT,
        id,
        decision,
        actor_id,
        rejection_reason,
        "Deposit not found",
        "This deposit has already been decided",
    )
    .await?;
    if decision != "APPROVED" {
        return Ok(json!({ "deposit": deposit, "creditNote": Value::Null }));
    }
    let credit_note = insert_credit_note(
        conn,
        &tenant_id,
        amount,
        &currency,
        &format!("Flexible deposit approved ({id})"),
        None,
    )
    .await?;
    let credit_id = credit_note
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let sql = format!(
        "UPDATE \"PrepaidDeposit\" SET \"creditNoteId\" = $1, \
         \"updatedAt\" = $2::timestamp WHERE id = $3 RETURNING {} AS j",
        obj_json("", DEPOSIT)
    );
    let deposit = fetch_json_row(conn, &sql, &vec![s(&credit_id), s(&wall_now()), s(id)])
        .await?
        .unwrap_or(deposit);
    Ok(json!({ "deposit": deposit, "creditNote": credit_note }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn poisha_exact() {
        assert_eq!(parse_poisha("810.45"), 81045);
        assert_eq!(parse_poisha("0.005"), 1);
        assert_eq!(parse_poisha("-1.005"), -101);
        assert_eq!(parse_poisha("60"), 6000);
        assert_eq!(fmt_poisha(81045), "810.45");
        assert_eq!(fmt_poisha(-5), "-0.05");
        assert_eq!(num_poisha(6000).to_string(), "60");
        assert_eq!(num_poisha(740).to_string(), "7.4");
        // Proof cascade arithmetic: 900.50 total, 60 due cap.
        let due = parse_poisha("900.50") - parse_poisha("840.50");
        assert_eq!(due, 6000);
    }
}
