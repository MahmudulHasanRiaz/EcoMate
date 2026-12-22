//! Wave 14 courier-settlement read tranche. Node evidence fetched
//! via GitHub get_file_contents (MahmudulHasanRiaz/EcoMate main):
//! courier-settlement.controller.ts (local wave10 copy),
//! overview.service.ts, exceptions.service.ts,
//! column-mapping.service.ts, adjustments.service.ts (list),
//! reconciliation.service.ts (listFinanceRules), snapshot.service.ts,
//! dto/courier-settlement.dto.ts, overview-query.ts,
//! courier-settlement-drizzle.repository.ts (read SQL shapes),
//! courier-settlement-pinned-drizzle.repository.ts (scalar specs),
//! cost-projection.ts (FINALIZED_INVOICE_STATES), economics.ts.
//! tenant_id=$1::uuid on every table/join/subquery; Decimal sums
//! ::text parsed exact, round2 = HALF_UP 2dp (Node float round2
//! divergences not replicated); dates stored UTC wall, emitted
//! ISO-Z; Prisma Decimal fields emitted ::text strings.

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::ApiError;
use super::db_err;

const FINALIZED: [&str; 5] = [
    "ACCOUNTING_POSTED",
    "FINALIZED_PENDING_ACCOUNTING",
    "ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED",
    "ADJUSTED",
    "RECONCILED",
];
const DRAFT: [&str; 3] = ["UPLOADED", "ANALYZED", "MAPPING_REQUIRED"];
pub(super) const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

pub(super) fn round2(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Exact Decimal -> JSON number (Node Number()/round2 outputs).
pub(super) fn num(d: Decimal) -> Value {
    serde_json::from_str(&round2(d).normalize().to_string()).unwrap_or_else(|_| json!(0))
}

pub(super) fn dec_text(v: Option<String>) -> Decimal {
    v.and_then(|s| s.parse().ok()).unwrap_or(Decimal::ZERO)
}

pub(super) fn dec_value(v: &Value) -> Decimal {
    match v {
        Value::Number(n) => n.to_string().parse().unwrap_or(Decimal::ZERO),
        Value::String(s) => s.parse().unwrap_or(Decimal::ZERO),
        _ => Decimal::ZERO,
    }
}

/// Account filter: 0=all, 1=legacy(NULL), 2=specific id.
pub struct AccountFilter {
    pub mode: i64,
    pub id: Option<String>,
}

impl AccountFilter {
    pub fn from_query(raw: Option<&str>) -> Self {
        match raw.filter(|s| !s.is_empty()) {
            None => Self { mode: 0, id: None },
            Some("legacy") => Self { mode: 1, id: None },
            Some(id) => Self {
                mode: 2,
                id: Some(id.to_string()),
            },
        }
    }
}

/// SQL fragment: column matches account params ($m mode, $i id).
fn acct(col: &str, mode: usize, id: usize) -> String {
    format!(
        "(${mode}::bigint = 0 OR (${mode}::bigint = 1 AND {col} IS NULL) \
         OR (${mode}::bigint = 2 AND {col} = ${id}))"
    )
}

pub(super) async fn rows_json(
    conn: &mut PgConnection,
    sql: String,
    binds: Vec<Bind>,
) -> Result<Vec<Value>, ApiError> {
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
    for b in &binds {
        q = match b {
            Bind::Tenant(t) => q.bind(*t),
            Bind::Text(s) => q.bind(s.as_deref()),
            Bind::Int(n) => q.bind(*n),
            Bind::Bool(v) => q.bind(*v),
            Bind::Texts(v) => q.bind(v),
        };
    }
    let rows = q.fetch_all(&mut *conn).await.map_err(db_err)?;
    Ok(rows.iter().map(|r| r.get::<Value, _>("j")).collect())
}

pub(super) enum Bind {
    Tenant(Uuid),
    Text(Option<String>),
    Int(i64),
    Bool(bool),
    Texts(Vec<String>),
}

pub(super) fn text(v: Option<&str>) -> Bind {
    Bind::Text(v.map(str::to_string))
}

// ── Invoices list ──
