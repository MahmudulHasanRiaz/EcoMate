//! Golden tests pinned to Node dhaka-time / range / KPI semantics.

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use rust_decimal::Decimal;
use std::str::FromStr;

use super::model::*;
use super::rules::*;

fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// 2026-12-22T00:00:00Z in epoch ms.
const DEC22_UTC: i64 = 1_797_897_600_000;

#[test]
fn dhaka_day_boundary_1759_vs_1800z() {
    // 17:59:59.999Z = 23:59:59.999 Dhaka same civil date;
    // 18:00:00Z = 00:00 Dhaka next day. Dashboard counting principle 7.
    let before = DEC22_UTC - 6 * 3_600_000 - 1; // 2026-12-21T17:59:59.999Z
    let at = DEC22_UTC - 6 * 3_600_000; // 2026-12-21T18:00:00Z
    assert_eq!(dhaka_date_string(before), "2026-12-21");
    assert_eq!(dhaka_date_string(at), "2026-12-22");
    assert_eq!(start_of_dhaka_day(at), at);
    assert_eq!(end_of_dhaka_day(before), before);
}

#[test]
fn dhaka_day_range_date_only() {
    let day = dhaka_day_range("2026-12-22").unwrap();
    assert_eq!(iso_string(day.start_ms), "2026-12-21T18:00:00.000Z");
    assert_eq!(iso_string(day.end_ms), "2026-12-22T17:59:59.999Z");
    assert_eq!(day.end_ms - day.start_ms, DAY_MS - 1);
}

#[test]
fn dhaka_day_range_iso_datetime_is_full_day() {
    // Node audit fix: 'T' input resolves to the full Dhaka day, not an
    // instant. 2026-12-22T10:00Z = 16:00 Dhaka on the 22nd.
    let day = dhaka_day_range("2026-12-22T10:00:00.000Z").unwrap();
    assert_eq!(iso_string(day.start_ms), "2026-12-21T18:00:00.000Z");
    assert_eq!(iso_string(day.end_ms), "2026-12-22T17:59:59.999Z");
    // Day-boundary instants resolve to the identical range.
    let edge = dhaka_day_range("2026-12-21T18:00:00.000Z").unwrap();
    assert_eq!(edge, day);
}

#[test]
fn dhaka_day_range_invalid_is_none() {
    assert_eq!(dhaka_day_range(""), None);
    assert_eq!(dhaka_day_range("not-a-date"), None);
    assert_eq!(dhaka_day_range("2026-13-01"), None);
}

#[test]
fn parse_iso_with_offset() {
    // 2026-12-22T06:00+06:00 == 2026-12-22T00:00Z.
    assert_eq!(
        parse_iso_instant_ms("2026-12-22T06:00:00+06:00"),
        Some(DEC22_UTC)
    );
    assert_eq!(
        parse_iso_instant_ms("2026-12-22T00:00:00.000Z"),
        Some(DEC22_UTC)
    );
}

#[test]
fn range_presets_and_comparison() {
    // now = 2026-12-22T10:00Z (16:00 Dhaka, 22nd).
    let now = DEC22_UTC + 10 * 3_600_000;
    let today = resolve_analytics_range(RangePreset::Today, None, None, now).unwrap();
    assert_eq!(today.period_days, 1);
    assert_eq!(today.granularity, Granularity::Hour);
    assert_eq!(today.prev_end_ms, today.start_ms - 1);
    assert_eq!(dhaka_date_string(today.prev_start_ms), "2026-12-21");

    let last30 = resolve_analytics_range(RangePreset::Last30Days, None, None, now).unwrap();
    assert_eq!(last30.period_days, 30);
    assert_eq!(last30.granularity, Granularity::Day);
    assert_eq!(dhaka_date_string(last30.start_ms), "2026-11-23");
    assert_eq!(dhaka_date_string(last30.end_ms), "2026-12-22");

    let month = resolve_analytics_range(RangePreset::ThisMonth, None, None, now).unwrap();
    assert_eq!(dhaka_date_string(month.start_ms), "2026-12-01");
    assert_eq!(month.period_days, 22);

    let quarter = resolve_analytics_range(RangePreset::ThisQuarter, None, None, now).unwrap();
    assert_eq!(dhaka_date_string(quarter.start_ms), "2026-10-01");

    let year = resolve_analytics_range(RangePreset::ThisYear, None, None, now).unwrap();
    assert_eq!(dhaka_date_string(year.start_ms), "2026-01-01");
    assert_eq!(year.granularity, Granularity::Month);
}

#[test]
fn range_custom_errors_match_node() {
    let now = DEC22_UTC;
    let err =
        resolve_analytics_range(RangePreset::Custom, Some("2026-12-01"), None, now).unwrap_err();
    assert_eq!(
        err.to_string(),
        "custom preset requires both startDate and endDate (YYYY-MM-DD); \
         received startDate=2026-12-01 endDate=missing"
    );
    let err = resolve_analytics_range(
        RangePreset::Custom,
        Some("2026-12-10"),
        Some("2026-12-01"),
        now,
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .starts_with("range end precedes range start:")
    );
    let ok = resolve_analytics_range(
        RangePreset::Custom,
        Some("2026-12-01"),
        Some("2026-12-07"),
        now,
    )
    .unwrap();
    assert_eq!(ok.period_days, 7);
}

#[test]
fn granularity_bounds() {
    assert_eq!(auto_granularity(2), Granularity::Hour);
    assert_eq!(auto_granularity(3), Granularity::Day);
    assert_eq!(auto_granularity(62), Granularity::Day);
    assert_eq!(auto_granularity(63), Granularity::Week);
    assert_eq!(auto_granularity(185), Granularity::Week);
    assert_eq!(auto_granularity(186), Granularity::Month);
}

#[test]
fn sales_kpi_math_exact() {
    let d = sales_kpi_derived(dec("1000.00"), 3, dec("25.00"));
    assert_eq!(d.aov, dec("333.33"));
    assert_eq!(d.refund_rate, dec("2.50"));
    // Zero denominators -> 0, never NaN.
    let z = sales_kpi_derived(Decimal::ZERO, 0, Decimal::ZERO);
    assert_eq!(z.aov, Decimal::ZERO);
    assert_eq!(z.refund_rate, Decimal::ZERO);
    // Half-up boundary: 4.27/2 = 2.135 -> 2.14 (exact; float gives 2.13).
    let h = sales_kpi_derived(dec("4.27"), 2, Decimal::ZERO);
    assert_eq!(h.aov, dec("2.14"));
}

#[test]
fn marketing_kpi_math() {
    let d = marketing_kpi_derived(100, 40, 10);
    assert_eq!(d.bounce_rate, dec("25.00"));
    assert_eq!(d.pages_per_session, dec("2.50"));
    let z = marketing_kpi_derived(0, 0, 0);
    assert_eq!(z.bounce_rate, Decimal::ZERO);
    assert_eq!(share_percentage(1, 3), dec("33.33"));
    assert_eq!(share_percentage(5, 0), Decimal::ZERO);
}

#[test]
fn fill_day_series_zero_fills_dhaka_days() {
    let start = dhaka_day_range("2026-12-20").unwrap().start_ms;
    let end = dhaka_day_range("2026-12-22").unwrap().end_ms;
    let rows = vec![
        ("2026-12-20".to_string(), dec("10.50")),
        ("2026-12-22".to_string(), dec("7.25")),
    ];
    let series = fill_day_series(start, end, &rows);
    assert_eq!(series.len(), 3);
    assert_eq!(series[0].value, dec("10.50"));
    assert_eq!(series[1].date, "2026-12-21");
    assert_eq!(series[1].value, Decimal::ZERO);
    assert_eq!(series[2].value, dec("7.25"));
}

#[test]
fn cache_ttl_and_keys() {
    let now = DEC22_UTC;
    assert_eq!(analytics_cache_ttl_ms(now, now), 60_000);
    assert_eq!(analytics_cache_ttl_ms(now - 5 * 60_000, now), 60_000);
    assert_eq!(analytics_cache_ttl_ms(now - 5 * 60_000 - 1, now), 900_000);
    let key = analytics_cache_key(
        "overview",
        &[
            ("preset", Some("today")),
            ("channel", None),
            ("store", Some("")),
        ],
        true,
    );
    assert_eq!(key, "analytics:overview:[[\"preset\",\"today\"]]:ch1");
    let dkey = dashboard_cache_key(
        "stats",
        &[("startDate", Some("2026-12-01")), ("endDate", None)],
    );
    assert_eq!(
        dkey,
        "analytics:dashboard:stats:[[\"startDate\",\"2026-12-01\"]]"
    );
}

#[test]
fn status_tiles_activity_and_cohort() {
    let statuses = vec![
        ("Pending".to_string(), "#aaa".to_string(), 1),
        ("Delivered".to_string(), "#0a0".to_string(), 9),
        ("Shipping".to_string(), "#00a".to_string(), 7),
    ];
    // Delivered entered by 5 distinct orders (SQL already deduped
    // timeline+dispatch); Pending takes creation count, not events.
    let events = vec![
        (Some("Delivered".to_string()), 5),
        (Some("Pending".to_string()), 99),
        (None, 3),
    ];
    let tiles = activity_status_counts(&statuses, &events, 12);
    assert_eq!(count_of(&tiles, "Pending"), 12);
    assert_eq!(count_of(&tiles, "Delivered"), 5);
    assert_eq!(count_of(&tiles, "Shipping"), 0);

    let cohort = cohort_status_counts(
        &[(
            "s1".to_string(),
            "Pending".to_string(),
            "#aaa".to_string(),
            1,
        )],
        &[],
    );
    assert_eq!(cohort[0].count, 0);
}

#[test]
fn name_and_limit_rules() {
    assert_eq!(
        split_customer_name("  Rahim  Uddin Ahmed "),
        ("Rahim".to_string(), "Uddin Ahmed".to_string())
    );
    assert_eq!(split_customer_name(""), ("".to_string(), "".to_string()));
    assert_eq!(
        pending_customer_name(Some("Rahim"), None, Some("Guest")),
        "Rahim"
    );
    assert_eq!(pending_customer_name(None, None, Some("Guest")), "Guest");
    assert_eq!(pending_customer_name(None, None, None), "Unknown");
    assert_eq!(clamp_top_limit(0), 1);
    assert_eq!(clamp_top_limit(500), 100);
}
