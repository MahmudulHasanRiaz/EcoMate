//! Shared BA repo helpers. Every query: explicit `tenant_id =
//! $1::uuid` on every table/join + RLS GUC via `with_tenant`.
//! Naive TIMESTAMP columns store UTC wall time: bounds convert
//! bound-side `col >= ($n::timestamptz AT TIME ZONE 'UTC')`;
//! selected instants come back as epoch-ms bigint. Money `::text`
//! -> exact Decimal, never float in the SQL layer.
use rust_decimal::Decimal;
use sqlx::Row;
use std::str::FromStr;
use time::OffsetDateTime;

pub fn ts(ms: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH)
}

pub fn dec(row: &sqlx::postgres::PgRow, col: &str) -> Decimal {
    row.try_get::<Option<String>, _>(col)
        .ok()
        .flatten()
        .and_then(|s| Decimal::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn dec_opt(row: &sqlx::postgres::PgRow, col: &str) -> Option<Decimal> {
    row.try_get::<Option<String>, _>(col)
        .ok()
        .flatten()
        .and_then(|s| Decimal::from_str(&s).ok())
}

pub fn text(row: &sqlx::postgres::PgRow, col: &str) -> Option<String> {
    row.try_get::<Option<String>, _>(col).ok().flatten()
}

pub fn int(row: &sqlx::postgres::PgRow, col: &str) -> i64 {
    row.try_get::<Option<i64>, _>(col)
        .ok()
        .flatten()
        .unwrap_or(0)
}

pub fn int_opt(row: &sqlx::postgres::PgRow, col: &str) -> Option<i64> {
    row.try_get::<Option<i64>, _>(col).ok().flatten()
}

pub fn count_text(row: &sqlx::postgres::PgRow, col: &str) -> i64 {
    text(row, col).and_then(|s| s.parse().ok()).unwrap_or(0)
}

/// SQL fragment: naive-UTC timestamp column as epoch ms.
pub fn epoch_ms(expr: &str) -> String {
    format!("(extract(epoch from ({expr} AT TIME ZONE 'UTC')) * 1000)::bigint")
}
