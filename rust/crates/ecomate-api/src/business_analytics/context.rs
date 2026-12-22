//! Resolved context + envelope/meta + Dhaka bucket edges.
//! Node: `analytics-filter.service.ts resolveContext`,
//! `analytics-envelope.util.ts buildMeta/kpi*`,
//! `analytics-overview.service.ts bucketEdges/fittingGranularity`.
//! Money is exact Decimal; JSON rendering goes through the shortest
//! f64 form exactly like the analytics module's `number()` — Node
//! `Number(decimal)` float divergences are reported, not replicated.
use ecomate_domain::analytics::{
    AnalyticsRange, DAY_MS, DHAKA_OFFSET_MS, FORMULA_VERSION, Granularity, RangePreset,
    days_from_civil, dhaka_date_parts, iso_string, resolve_analytics_range, start_of_dhaka_day,
};
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::dto::{ApiError, FilterQuery};

pub fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp_nanos() as i64 / 1_000_000
}

/// Exact Decimal -> JSON number (Node `Number(...)` shape).
pub fn number(d: Decimal) -> Value {
    d.normalize()
        .to_string()
        .parse::<f64>()
        .ok()
        .and_then(serde_json::Number::from_f64)
        .map_or_else(|| json!(0), Value::Number)
}

pub struct Ctx {
    pub range: AnalyticsRange,
    pub granularity: Granularity,
}

pub fn granularity_of(s: &str) -> Granularity {
    match s {
        "hour" => Granularity::Hour,
        "week" => Granularity::Week,
        "month" => Granularity::Month,
        _ => Granularity::Day,
    }
}
pub fn granularity_name(g: Granularity) -> &'static str {
    match g {
        Granularity::Hour => "hour",
        Granularity::Day => "day",
        Granularity::Week => "week",
        Granularity::Month => "month",
    }
}

/// Node `resolveContext`: default preset last_30_days; custom needs
/// both dates (400, Node message); explicit granularity overrides.
pub fn resolve(q: &FilterQuery) -> Result<Ctx, ApiError> {
    let preset_s = q.preset.as_deref().unwrap_or("last_30_days");
    if preset_s == "custom" && (q.start_date.is_none() || q.end_date.is_none()) {
        return Err(ApiError::bad(
            "custom preset requires both startDate and endDate (YYYY-MM-DD)",
        ));
    }
    let preset = RangePreset::parse(preset_s).unwrap_or(RangePreset::Last30Days);
    let range = resolve_analytics_range(
        preset,
        q.start_date.as_deref(),
        q.end_date.as_deref(),
        now_ms(),
    )
    .map_err(|e| ApiError::bad(e.to_string()))?;
    let granularity = q
        .granularity
        .as_deref()
        .map_or(range.granularity, granularity_of);
    Ok(Ctx { range, granularity })
}

/// Node `buildMeta`.
pub fn build_meta(
    ctx: &Ctx,
    q: &FilterQuery,
    cost_coverage: Value,
    ladder_state: &str,
    thresholds: Value,
    date_basis: &str,
) -> Value {
    let now = iso_string(now_ms());
    json!({
        "range": {
            "start": iso_string(ctx.range.start_ms),
            "end": iso_string(ctx.range.end_ms),
            "periodDays": ctx.range.period_days,
        },
        "comparison": {
            "prevStart": iso_string(ctx.range.prev_start_ms),
            "prevEnd": iso_string(ctx.range.prev_end_ms),
        },
        "filters": q.to_json(),
        "granularity": granularity_name(ctx.granularity),
        "generatedAt": now,
        "dataAsOf": now,
        "formulaVersion": FORMULA_VERSION,
        "recognition": "delivered-only",
        "costCoverage": cost_coverage,
        "ladderState": ladder_state,
        "thresholds": thresholds,
        "dateBasis": date_basis,
    })
}

// KPI envelope constructors (Node kpiOk/kpiZero/...). Key order is
// value,state,reason,basis,dateBasis,estimatedReference as Node.
pub fn kpi_ok_date_basis(value: Value, date_basis: &str) -> Value {
    json!({"value": value, "state": "ok", "dateBasis": date_basis})
}
pub fn kpi_zero(reason: &str) -> Value {
    json!({"value": 0, "state": "zero", "reason": reason})
}
pub fn kpi_no_data(reason: &str) -> Value {
    json!({"value": null, "state": "no_data", "reason": reason})
}
pub fn kpi_not_applicable(reason: &str) -> Value {
    json!({"value": null, "state": "not_applicable", "reason": reason})
}
pub fn kpi_unavailable(reason: &str) -> Value {
    json!({"value": null, "state": "unavailable", "reason": reason})
}

/// One Dhaka bucket edge (Node `BucketEdge`).
#[derive(Debug, Clone)]
pub struct BucketEdge {
    pub start_ms: i64,
    pub end_ms: i64,
    pub label: String,
}

const HOUR_MS: i64 = 3_600_000;
pub const TREND_BUCKET_CAP: usize = 366;

/// Node `bucketEdges`: month = Dhaka calendar months; day aligns to
/// Dhaka midnights; hour/week anchor at range start (epoch-aligned).
pub fn bucket_edges(start_ms: i64, end_ms: i64, g: Granularity) -> Vec<BucketEdge> {
    let mut edges = Vec::new();
    if g == Granularity::Month {
        let (mut y, mut m, _) = dhaka_date_parts(start_ms);
        loop {
            let b_start = days_from_civil(y, m, 1) * DAY_MS - DHAKA_OFFSET_MS;
            let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
            let b_end = days_from_civil(ny, nm, 1) * DAY_MS - DHAKA_OFFSET_MS - 1;
            if b_start > end_ms {
                break;
            }
            edges.push(BucketEdge {
                start_ms: b_start.max(start_ms),
                end_ms: b_end.min(end_ms),
                label: format!("{y}-{m:02}"),
            });
            if b_end >= end_ms {
                break;
            }
            y = ny;
            m = nm;
        }
        return edges;
    }
    let step = match g {
        Granularity::Hour => HOUR_MS,
        Granularity::Day => DAY_MS,
        _ => 7 * DAY_MS,
    };
    let mut cursor = if g == Granularity::Day {
        start_of_dhaka_day(start_ms)
    } else {
        start_ms.div_euclid(step) * step
    };
    if cursor > start_ms {
        cursor -= step;
    }
    while cursor <= end_ms {
        let b_start = cursor.max(start_ms);
        let b_end = (cursor + step - 1).min(end_ms);
        let (y, m, d) = dhaka_date_parts(b_start);
        let label = if g == Granularity::Hour {
            let hour = ((b_start + DHAKA_OFFSET_MS).rem_euclid(DAY_MS)) / HOUR_MS;
            format!("{y}-{m:02}-{d:02} {hour:02}:00")
        } else {
            format!("{y}-{m:02}-{d:02}")
        };
        edges.push(BucketEdge {
            start_ms: b_start,
            end_ms: b_end,
            label,
        });
        cursor += step;
    }
    edges
}

/// Node `fittingGranularity`: step up until buckets fit the cap.
pub fn fitting_granularity(start_ms: i64, end_ms: i64, requested: Granularity) -> Granularity {
    let order = [
        Granularity::Hour,
        Granularity::Day,
        Granularity::Week,
        Granularity::Month,
    ];
    let mut idx = order.iter().position(|g| *g == requested).unwrap_or(1);
    while idx < order.len() - 1 {
        if bucket_edges(start_ms, end_ms, order[idx]).len() <= TREND_BUCKET_CAP {
            return order[idx];
        }
        idx += 1;
    }
    order[idx]
}

/// Weakest-wins ladder state (Node `ladderState` in coverage util).
pub fn ladder_state(states: &[&str]) -> &'static str {
    let contributing: Vec<&&str> = states.iter().filter(|s| **s != "not_applicable").collect();
    if contributing.is_empty() {
        return "actual";
    }
    if contributing.contains(&&"unavailable") {
        return "unavailable";
    }
    if contributing.contains(&&"estimated") {
        return "estimated";
    }
    "actual"
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use ecomate_domain::analytics::dhaka_day_range;

    #[test]
    fn day_edges_align_dhaka() {
        let s = dhaka_day_range("2026-01-01").unwrap();
        let e = dhaka_day_range("2026-01-03").unwrap();
        let edges = bucket_edges(s.start_ms, e.end_ms, Granularity::Day);
        assert_eq!(edges.len(), 3);
        assert_eq!(edges[0].label, "2026-01-01");
        assert_eq!(edges[2].label, "2026-01-03");
        assert_eq!(edges[0].start_ms, s.start_ms);
    }
    #[test]
    fn month_edges_and_fitting() {
        let s = dhaka_day_range("2026-01-15").unwrap();
        let e = dhaka_day_range("2026-03-02").unwrap();
        let edges = bucket_edges(s.start_ms, e.end_ms, Granularity::Month);
        assert_eq!(
            edges.iter().map(|x| x.label.as_str()).collect::<Vec<_>>(),
            ["2026-01", "2026-02", "2026-03"]
        );
        // 400 days at hour granularity steps up to week (58 buckets
        // fit the 366 cap); 3000 days must reach month.
        let end = s.start_ms + 400 * DAY_MS;
        assert_eq!(
            fitting_granularity(s.start_ms, end, Granularity::Hour),
            Granularity::Week
        );
        let end = s.start_ms + 3000 * DAY_MS;
        assert_eq!(
            fitting_granularity(s.start_ms, end, Granularity::Hour),
            Granularity::Month
        );
    }
    #[test]
    fn kpi_shapes() {
        assert_eq!(kpi_zero("r")["state"], "zero");
        assert_eq!(kpi_no_data("r")["value"], Value::Null);
        assert_eq!(ladder_state(&["actual", "not_applicable"]), "actual");
        assert_eq!(ladder_state(&["estimated", "unavailable"]), "unavailable");
    }
    #[test]
    fn custom_requires_dates() {
        let q = FilterQuery {
            preset: Some("custom".into()),
            ..Default::default()
        };
        assert!(resolve(&q).is_err());
    }
}
