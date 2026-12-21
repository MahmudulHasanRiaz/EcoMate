//! Analytics value types: Dhaka time, ranges, KPI envelope.
//!
//! Node evidence (main 69d487c): `common/utils/dhaka-time.ts`,
//! `business-analytics/analytics-range.util.ts`,
//! `business-analytics/analytics-envelope.util.ts`.
//! Instants are Unix epoch milliseconds (i64) — pure, no IO, no tz db:
//! Asia/Dhaka is fixed UTC+6, no DST, exactly as Node assumes.

use serde::Serialize;

use super::errors::AnalyticsError;

/// Fixed Dhaka offset from UTC, milliseconds.
pub const DHAKA_OFFSET_MS: i64 = 6 * 60 * 60 * 1000;
/// One day, milliseconds.
pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// Start of the Dhaka day containing `instant_ms`, as epoch ms.
/// Node: `startOfDhakaDay`.
pub fn start_of_dhaka_day(instant_ms: i64) -> i64 {
    let shifted = instant_ms + DHAKA_OFFSET_MS;
    shifted.div_euclid(DAY_MS) * DAY_MS - DHAKA_OFFSET_MS
}

/// End of the Dhaka day containing `instant_ms` (23:59:59.999 Dhaka).
/// Node: `endOfDhakaDay`.
pub fn end_of_dhaka_day(instant_ms: i64) -> i64 {
    start_of_dhaka_day(instant_ms) + DAY_MS - 1
}

/// Start of the Dhaka month containing `instant_ms`.
/// Node: `startOfDhakaMonth`.
pub fn start_of_dhaka_month(instant_ms: i64) -> i64 {
    let (y, m, _) = dhaka_date_parts(instant_ms);
    days_from_civil(y, m, 1) * DAY_MS - DHAKA_OFFSET_MS
}

/// Dhaka calendar parts (year, month 1-12, day) of an instant.
/// Node: `dhakaDateParts`.
pub fn dhaka_date_parts(instant_ms: i64) -> (i64, u32, u32) {
    let days = (instant_ms + DHAKA_OFFSET_MS).div_euclid(DAY_MS);
    civil_from_days(days)
}

/// `YYYY-MM-DD` of the Dhaka day containing an instant.
/// Node: `dhakaDateString` / `dhakaDayKey`.
pub fn dhaka_date_string(instant_ms: i64) -> String {
    let (y, m, d) = dhaka_date_parts(instant_ms);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Truncate an instant to its Dhaka hour bucket. Node: `dhakaHourBucket`.
pub fn dhaka_hour_bucket(instant_ms: i64) -> i64 {
    let shifted = instant_ms + DHAKA_OFFSET_MS;
    shifted.div_euclid(3_600_000) * 3_600_000 - DHAKA_OFFSET_MS
}

/// A resolved Dhaka day: `[start_ms, end_ms]` inclusive, end = start+DAY-1.
/// Node `dhakaDayRange` returns `{start, end}` Dates or nulls; invalid
/// input yields an Invalid Date in Node (comparisons silently false).
/// Here invalid input is `None` — callers must fail closed, never widen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DhakaDay {
    /// Day start instant, epoch ms (18:00Z previous day).
    pub start_ms: i64,
    /// Day end instant, epoch ms (start + 86_399_999).
    pub end_ms: i64,
}

/// Interpret a date string as a Dhaka calendar day. Node `dhakaDayRange`:
/// - `YYYY-MM-DD` → that Dhaka day;
/// - string containing `T` (ISO datetime) → full Dhaka day containing it;
/// - anything else → Node `new Date(str)` single instant (start == end);
///   only the ISO forms JS parses deterministically are accepted here,
///   the rest is `None` (documented divergence, fail-closed).
pub fn dhaka_day_range(date_str: &str) -> Option<DhakaDay> {
    if date_str.is_empty() {
        return None;
    }
    if date_str.contains('T') {
        let instant = parse_iso_instant_ms(date_str)?;
        return Some(DhakaDay {
            start_ms: start_of_dhaka_day(instant),
            end_ms: end_of_dhaka_day(instant),
        });
    }
    let b = date_str.as_bytes();
    if b.len() == 10 && b[4] == b'-' && b[7] == b'-' {
        let y: i64 = date_str.get(0..4)?.parse().ok()?;
        let m: u32 = date_str.get(5..7)?.parse().ok()?;
        let d: u32 = date_str.get(8..10)?.parse().ok()?;
        if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
            return None;
        }
        // Node Date.UTC rolls overflow days (2026-02-31 -> Mar 3); keep
        // that arithmetic instead of rejecting.
        let start = days_from_civil(y, m, 1) * DAY_MS + i64::from(d - 1) * DAY_MS - DHAKA_OFFSET_MS;
        return Some(DhakaDay {
            start_ms: start,
            end_ms: start + DAY_MS - 1,
        });
    }
    // Node fallback: new Date(str) as a single instant.
    let instant = parse_iso_instant_ms(date_str)?;
    Some(DhakaDay {
        start_ms: instant,
        end_ms: instant,
    })
}

/// Parse an ISO-8601 instant (`YYYY-MM-DDTHH:MM:SS(.sss)?(Z|±HH:MM)?`)
/// to epoch ms. No offset = UTC here; JS treats offset-less datetime as
/// server-local — production runs UTC, same result (documented).
pub fn parse_iso_instant_ms(s: &str) -> Option<i64> {
    let (date, rest) = s.split_once('T')?;
    let day = dhaka_day_range(date)?;
    let mut time = rest;
    let mut offset_ms: i64 = 0;
    if let Some(t) = time.strip_suffix('Z') {
        time = t;
    } else if let Some(idx) = time.rfind(['+', '-'])
        && idx > 0
    {
        let (t, off) = time.split_at(idx);
        let sign: i64 = if off.starts_with('-') { -1 } else { 1 };
        let off = &off[1..];
        let (oh, om) = off.split_once(':').unwrap_or((off, "0"));
        offset_ms = sign * (oh.parse::<i64>().ok()? * 60 + om.parse::<i64>().ok()?) * 60_000;
        time = t;
    }
    let mut parts = time.split(':');
    let hh: i64 = parts.next()?.parse().ok()?;
    let mm: i64 = parts.next().unwrap_or("0").parse().ok()?;
    let sec_part = parts.next().unwrap_or("0");
    let (ss, frac_ms) = match sec_part.split_once('.') {
        Some((ss, frac)) => {
            let mut f = frac.to_string();
            while f.len() < 3 {
                f.push('0');
            }
            (ss.parse::<i64>().ok()?, f[..3].parse::<i64>().ok()?)
        }
        None => (sec_part.parse::<i64>().ok()?, 0),
    };
    if hh > 24 || mm > 59 || ss > 60 {
        return None;
    }
    // day.start_ms is 18:00Z prev day = Dhaka midnight; civil UTC midnight
    // of the date part is start + offset.
    let utc_midnight = day.start_ms + DHAKA_OFFSET_MS;
    Some(utc_midnight + ((hh * 60 + mm) * 60 + ss) * 1000 + frac_ms - offset_ms)
}

/// Format epoch ms as ISO-8601 UTC with millis, JS `toISOString()` shape.
pub fn iso_string(instant_ms: i64) -> String {
    let days = instant_ms.div_euclid(DAY_MS);
    let rem = instant_ms.rem_euclid(DAY_MS);
    let (y, m, d) = civil_from_days(days);
    let (hh, mm, ss, ms) = (
        rem / 3_600_000,
        (rem / 60_000) % 60,
        (rem / 1000) % 60,
        rem % 1000,
    );
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{ms:03}Z")
}

/// Days since 1970-01-01 for a civil date (Howard Hinnant algorithm).
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = i64::from((m + 9) % 12);
    let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Civil date for days since 1970-01-01 (inverse of `days_from_civil`).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Business-analytics range presets. Node: `RangePreset`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RangePreset {
    /// Today (Dhaka).
    Today,
    /// Yesterday (Dhaka).
    Yesterday,
    /// Last 7 Dhaka days incl. today.
    Last7Days,
    /// Last 30 Dhaka days incl. today.
    Last30Days,
    /// Month to date (Dhaka).
    ThisMonth,
    /// Quarter to date (Dhaka).
    ThisQuarter,
    /// Year to date (Dhaka).
    ThisYear,
    /// Explicit start/end dates.
    Custom,
}

impl RangePreset {
    /// Parse the Node wire spelling.
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "today" => Self::Today,
            "yesterday" => Self::Yesterday,
            "last_7_days" => Self::Last7Days,
            "last_30_days" => Self::Last30Days,
            "this_month" => Self::ThisMonth,
            "this_quarter" => Self::ThisQuarter,
            "this_year" => Self::ThisYear,
            "custom" => Self::Custom,
            _ => return None,
        })
    }
}

/// Trend granularity. Node: `Granularity`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Granularity {
    /// Hourly buckets.
    Hour,
    /// Daily buckets.
    Day,
    /// Weekly buckets.
    Week,
    /// Monthly buckets.
    Month,
}

/// Auto-granularity bounds: hour ≤2d, day ≤62d, week ≤185d, else month.
pub fn auto_granularity(period_days: i64) -> Granularity {
    if period_days <= 2 {
        Granularity::Hour
    } else if period_days <= 62 {
        Granularity::Day
    } else if period_days <= 185 {
        Granularity::Week
    } else {
        Granularity::Month
    }
}

/// Resolved analytics range with comparison window. Node: `AnalyticsRange`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AnalyticsRange {
    /// Range start instant, epoch ms.
    pub start_ms: i64,
    /// Range end instant, epoch ms (inclusive).
    pub end_ms: i64,
    /// Inclusive Dhaka days in range.
    pub period_days: i64,
    /// Auto granularity for the period.
    pub granularity: Granularity,
    /// Comparison window start (immediately preceding, same length).
    pub prev_start_ms: i64,
    /// Comparison window end (= start - 1ms).
    pub prev_end_ms: i64,
}

/// Resolve a preset/custom range. Node: `resolveAnalyticsRange`.
/// `now_ms` is the anchor instant (Node default: now).
pub fn resolve_analytics_range(
    preset: RangePreset,
    start_date: Option<&str>,
    end_date: Option<&str>,
    now_ms: i64,
) -> Result<AnalyticsRange, AnalyticsError> {
    let (start_ms, end_ms) = match preset {
        RangePreset::Today => (start_of_dhaka_day(now_ms), end_of_dhaka_day(now_ms)),
        RangePreset::Yesterday => {
            let y = now_ms - DAY_MS;
            (start_of_dhaka_day(y), end_of_dhaka_day(y))
        }
        RangePreset::Last7Days => (
            start_of_dhaka_day(now_ms - 6 * DAY_MS),
            end_of_dhaka_day(now_ms),
        ),
        RangePreset::Last30Days => (
            start_of_dhaka_day(now_ms - 29 * DAY_MS),
            end_of_dhaka_day(now_ms),
        ),
        RangePreset::ThisMonth => (start_of_dhaka_month(now_ms), end_of_dhaka_day(now_ms)),
        RangePreset::ThisQuarter => {
            let (y, m, _) = dhaka_date_parts(now_ms);
            let qm = (m - 1) / 3 * 3 + 1;
            (
                days_from_civil(y, qm, 1) * DAY_MS - DHAKA_OFFSET_MS,
                end_of_dhaka_day(now_ms),
            )
        }
        RangePreset::ThisYear => {
            let (y, _, _) = dhaka_date_parts(now_ms);
            (
                days_from_civil(y, 1, 1) * DAY_MS - DHAKA_OFFSET_MS,
                end_of_dhaka_day(now_ms),
            )
        }
        RangePreset::Custom => {
            let (Some(sd), Some(ed)) = (start_date, end_date) else {
                return Err(AnalyticsError::CustomMissingDates {
                    start: start_date.unwrap_or("missing").to_string(),
                    end: end_date.unwrap_or("missing").to_string(),
                });
            };
            let (Some(s), Some(e)) = (dhaka_day_range(sd), dhaka_day_range(ed)) else {
                return Err(AnalyticsError::CustomUnresolvable {
                    start: sd.to_string(),
                    end: ed.to_string(),
                });
            };
            (s.start_ms, e.end_ms)
        }
    };
    if end_ms < start_ms {
        return Err(AnalyticsError::EndBeforeStart {
            start: iso_string(start_ms),
            end: iso_string(end_ms),
        });
    }
    let period_days = (end_ms - start_ms + 1 + DAY_MS / 2) / DAY_MS;
    let length = end_ms - start_ms;
    let prev_end_ms = start_ms - 1;
    Ok(AnalyticsRange {
        start_ms,
        end_ms,
        period_days,
        granularity: auto_granularity(period_days),
        prev_start_ms: prev_end_ms - length,
        prev_end_ms,
    })
}

/// KPI envelope state. Node: `KpiState` — null never renders as 0.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KpiState {
    /// Real value.
    Ok,
    /// True zero, with reason.
    Zero,
    /// No data (value null).
    NoData,
    /// Not applicable (value null, renders "—").
    NotApplicable,
    /// Unavailable (value null).
    Unavailable,
    /// Estimated value.
    Estimated,
}

/// KPI value envelope. Node: `KpiValue<T>`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct KpiValue {
    /// Value, or null for no_data/not_applicable/unavailable.
    pub value: Option<serde_json::Value>,
    /// Envelope state.
    pub state: KpiState,
    /// Human reason, when Node sets one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl KpiValue {
    /// Node `kpiOk`.
    pub fn ok(value: serde_json::Value) -> Self {
        Self {
            value: Some(value),
            state: KpiState::Ok,
            reason: None,
        }
    }
    /// Node `kpiZero`.
    pub fn zero(reason: impl Into<String>) -> Self {
        Self {
            value: Some(serde_json::json!(0)),
            state: KpiState::Zero,
            reason: Some(reason.into()),
        }
    }
    /// Node `kpiNoData`.
    pub fn no_data(reason: impl Into<String>) -> Self {
        Self {
            value: None,
            state: KpiState::NoData,
            reason: Some(reason.into()),
        }
    }
    /// Node `kpiNotApplicable`.
    pub fn not_applicable(reason: impl Into<String>) -> Self {
        Self {
            value: None,
            state: KpiState::NotApplicable,
            reason: Some(reason.into()),
        }
    }
    /// Node `kpiUnavailable`.
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            value: None,
            state: KpiState::Unavailable,
            reason: Some(reason.into()),
        }
    }
}

/// Business-analytics formula version. Node: `FORMULA_VERSION`.
pub const FORMULA_VERSION: &str = "analytics-p2/1.0";
