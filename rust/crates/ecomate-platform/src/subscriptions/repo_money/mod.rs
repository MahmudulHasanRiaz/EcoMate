//! Billing money cascades (wave 14 lane A). Node evidence:
//! `billing.money.drizzle.ts` whole-ops (approveProof,
//! createCreditNote open/applied, approve refund/deposit) +
//! `billing.writes.drizzle.ts` (reject proof/refund/deposit,
//! grant/revoke postpaid), main line. Every operation is one
//! platform tx (state.write), conditional PENDING/active claims
//! are the exactly-once guards, money is integer poisha end to
//! end (DB numeric text parsed exactly, never f64 arithmetic;
//! JSON numbers only where Node returned Number(Decimal)).
//! TOPUP invoices settle normally: paid_effects credits the
//! email/SMS lot via internal::topup::credit_paid_topup
//! (exactly-once PENDING claim, settings snapshot at credit).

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

mod proof_reject;
pub use proof_reject::*;
mod proof_approve;
pub use proof_approve::*;
mod postpaid_reviews;
pub use postpaid_reviews::*;
mod invoice_ops;
pub use invoice_ops::*;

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
