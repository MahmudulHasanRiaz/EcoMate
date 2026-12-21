//! Analytics bounded context: pure Dhaka-time/range/KPI logic.
//! Node modules: analytics, dashboard, business-analytics (envelope),
//! marketing attribution reads share the range/KPI foundations here.
//! Coverage: rust/ANALYTICS-COVERAGE.md.

mod errors;
mod model;
mod rules;

#[cfg(test)]
mod tests;

pub use errors::AnalyticsError;
pub use model::{
    AnalyticsRange, DAY_MS, DHAKA_OFFSET_MS, DhakaDay, FORMULA_VERSION, Granularity, KpiState,
    KpiValue, RangePreset, auto_granularity, civil_from_days, days_from_civil, dhaka_date_parts,
    dhaka_date_string, dhaka_day_range, dhaka_hour_bucket, end_of_dhaka_day, iso_string,
    parse_iso_instant_ms, resolve_analytics_range, start_of_dhaka_day, start_of_dhaka_month,
};
pub use rules::{
    DayBucket, MarketingKpiDerived, PENDING_DISPATCH_STATUS_NAMES, PENDING_ORDER_STATUS_NAMES,
    SalesKpiDerived, StatusCount, activity_status_counts, analytics_cache_key,
    analytics_cache_ttl_ms, clamp_top_limit, cohort_status_counts, count_of, dashboard_cache_key,
    fill_day_series, marketing_kpi_derived, pending_customer_name, round2, sales_kpi_derived,
    share_percentage, split_customer_name,
};
