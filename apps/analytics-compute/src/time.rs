//! Timestamp parsing.
//!
//! TS policy (`metric-contract.ts`, date-input policy): row/event dates
//! accept `Date|string|null` — unparseable strings and Invalid Dates coerce
//! to `null` (undated), never Invalid Date. Range/period bounds accept
//! `Date` only.
//!
//! The Rust core takes `DateTime<Utc>` (already parsed) everywhere; this
//! module is the one place that turns a raw timeline string into one, so
//! the "unparseable → None" rule lives here and nowhere else. The NestJS
//! adapter passes JS `Date` objects through as epoch millis and never
//! round-trips through strings, so adapter inputs cannot be unparseable;
//! string parsing exists for direct Rust callers and for the unit tests
//! that mirror the TS fixtures verbatim.

use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};

/// Parse an event timestamp the way `new Date(string)` would for ISO-8601
/// inputs. Returns `None` for missing/unparseable input — never an invalid
/// date. Accepted: RFC 3339 with offset (`2026-09-10T10:00:00+06:00`,
/// `...Z`), naive `YYYY-MM-DDTHH:MM:SS[.fff]` (read as UTC), and bare
/// `YYYY-MM-DD` (midnight UTC).
pub fn parse_timestamp(value: &str) -> Option<DateTime<Utc>> {
    let s = value.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc));
    }
    // chrono's RFC3339 parser rejects some ISO forms TS accepts (e.g. a
    // space separator or no colon in the offset); try the common variants.
    for fmt in [
        "%Y-%m-%dT%H:%M:%S%.f%:z",
        "%Y-%m-%dT%H:%M:%S%.f%z",
        "%Y-%m-%d %H:%M:%S%.f%:z",
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d",
    ] {
        if let Ok(dt) = DateTime::parse_from_str(s, fmt) {
            return Some(dt.with_timezone(&Utc));
        }
        if let Ok(ndt) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(Utc.from_utc_datetime(&ndt));
        }
        if let Ok(d) = NaiveDate::parse_from_str(s, fmt) {
            if let Some(ndt) = d.and_hms_opt(0, 0, 0) {
                return Some(Utc.from_utc_datetime(&ndt));
            }
        }
    }
    None
}

/// Epoch-millis → `DateTime<Utc>` (the adapter boundary: JS `Date` →
/// `getTime()` → this).
pub fn from_millis(millis: i64) -> Option<DateTime<Utc>> {
    DateTime::from_timestamp_millis(millis)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_offset_and_zulu() {
        assert!(parse_timestamp("2026-09-10T10:00:00+06:00").is_some());
        assert!(parse_timestamp("2026-09-10T10:00:00Z").is_some());
        assert_eq!(
            parse_timestamp("2026-09-10T10:00:00+06:00"),
            parse_timestamp("2026-09-10T04:00:00Z")
        );
    }

    #[test]
    fn unparseable_is_none_never_invalid() {
        assert_eq!(parse_timestamp("not-a-date"), None);
        assert_eq!(parse_timestamp(""), None);
        assert_eq!(parse_timestamp("2026-13-40T99:99:99Z"), None);
    }
}
