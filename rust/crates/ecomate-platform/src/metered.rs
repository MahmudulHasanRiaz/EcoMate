//! Metered close-out + tenant-usage fetch/parse (Node
//! pricing.service fetchPeriodUsage/resolveForSubscription,
//! pricing-document, pricing-engine, tenants prepareChangePlan;
//! main-era snapshot in ci-lane0, 2026-12-20).
//!
//! Money is exact `Decimal` from JSON/DB text, HALF_UP once per
//! persisted line (Node round2 on positive values). External HTTP
//! always runs outside DB transactions. Secrets are read from env
//! per call, sent only to the tenant backend, never logged.

use std::str::FromStr;
use std::time::Duration;

use ecomate_core::error::HttpError;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Map, Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_json, fetch_json_one};
use crate::state::PlatformState;

pub(crate) const LIMIT_KEYS: [&str; 18] = [
    "products",
    "staff_users",
    "orders_per_month",
    "storage_mb",
    "woocommerce_stores",
    "shopify_stores",
    "custom_stores",
    "warehouses",
    "courier_accounts_per_courier",
    "courier_accounts_steadfast",
    "courier_accounts_pathao",
    "courier_accounts_redx",
    "courier_accounts_carrybee",
    "landing_pages",
    "tracking_groups_meta",
    "tracking_groups_tiktok",
    "tracking_groups_ga4",
    "tracking_groups_clarity",
];

pub(crate) const LIMIT_LABELS: [(&str, &str); 18] = [
    ("products", "Products"),
    ("staff_users", "Staff users"),
    ("orders_per_month", "Orders per month"),
    ("storage_mb", "Media storage (MB)"),
    ("woocommerce_stores", "WooCommerce stores"),
    ("shopify_stores", "Shopify stores"),
    ("custom_stores", "Custom stores"),
    ("warehouses", "Warehouses"),
    (
        "courier_accounts_per_courier",
        "Courier accounts per courier",
    ),
    ("courier_accounts_steadfast", "Steadfast accounts"),
    ("courier_accounts_pathao", "Pathao accounts"),
    ("courier_accounts_redx", "RedX accounts"),
    ("courier_accounts_carrybee", "CarryBee accounts"),
    ("landing_pages", "Landing pages"),
    ("tracking_groups_meta", "Meta tracking groups"),
    ("tracking_groups_tiktok", "TikTok tracking groups"),
    ("tracking_groups_ga4", "GA4 tracking groups"),
    ("tracking_groups_clarity", "Clarity tracking groups"),
];

pub(crate) const METER_KEYS: [&str; 6] = [
    "orders_per_month",
    "sync_operations",
    "swu",
    "tracked_events",
    "emails_sent",
    "storage_gb_months",
];

/// Backend-reported meters stored by usage refresh (emails_sent
/// comes from the platform ledger, never the backend payload).
pub(crate) const BACKEND_METER_KEYS: [&str; 4] = [
    "sync_operations",
    "swu",
    "tracked_events",
    "storage_gb_months",
];

pub(crate) const EXTRA_USAGE_METRICS: [&str; 8] = [
    "sync_operations",
    "orders_storefront",
    "orders_imported",
    "orders_other",
    "swu",
    "tracked_events",
    "emails_sent",
    "storage_gb_months",
];

pub(crate) fn is_limit_key(key: &str) -> bool {
    LIMIT_KEYS.contains(&key)
}

pub(crate) fn is_meter_key(key: &str) -> bool {
    METER_KEYS.contains(&key)
}

pub(crate) fn is_known_usage_metric(key: &str) -> bool {
    is_limit_key(key) || EXTRA_USAGE_METRICS.contains(&key)
}

fn bad_gateway(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::new(502, message))
}

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn conflict(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(message))
}

// ── Decimal / JS number helpers ────────────────────────────────

/// JSON number -> exact Decimal (Node `typeof === 'number'`
/// checks: strings are NOT numbers here).
pub(crate) fn dec_of_number(v: Option<&Value>) -> Option<Decimal> {
    match v {
        Some(Value::Number(n)) => Decimal::from_str(&n.to_string()).ok(),
        _ => None,
    }
}

pub(crate) fn dec_of_text(text: &str) -> Option<Decimal> {
    Decimal::from_str(text.trim()).ok()
}

fn non_negative_number(v: Option<&Value>) -> Option<Decimal> {
    dec_of_number(v).filter(|d| *d >= Decimal::ZERO)
}

fn non_negative_int(v: Option<&Value>) -> Option<Decimal> {
    dec_of_number(v).filter(|d| *d >= Decimal::ZERO && d.fract() == Decimal::ZERO)
}

/// Node round2 for the non-negative money values the engine
/// produces: HALF_UP at 2dp, exact.
pub(crate) fn round2_dec(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// JSON number from a Decimal, trailing zeros stripped
/// (Node Number / BigNumber display).
pub(crate) fn dec_json(d: Decimal) -> Value {
    let text = d.normalize().to_string();
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

/// JS `String(number)` for the magnitudes pricing carries.
pub(crate) fn dec_js_string(d: Decimal) -> String {
    if d == Decimal::ZERO {
        return "0".to_string();
    }
    d.normalize().to_string()
}

/// Exact poisha from a 2dp-rounded Decimal.
pub(crate) fn poisha_of(d: Decimal) -> i128 {
    let rounded = round2_dec(d);
    let text = format!("{rounded:.2}");
    let (neg, rest) = match text.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, text.as_str()),
    };
    let digits: String = rest.chars().filter(|c| *c != '.').collect();
    let value: i128 = digits.parse().unwrap_or(0);
    if neg { -value } else { value }
}

/// JS `String(value)` for the metering metric slot (kept verbatim
/// by the lenient parser; the engine rejects unknown keys).
fn js_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => match Decimal::from_str(&n.to_string()) {
            Ok(d) => dec_js_string(d),
            Err(_) => n.to_string(),
        },
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(Some(item))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

// ── time (unix millis, Asia/Dhaka = UTC+6, no DST) ─────────────

pub(crate) const DAY_MS: i64 = 86_400_000;
const DHAKA_OFFSET_MS: i64 = 6 * 60 * 60 * 1000;

pub(crate) fn now_ms() -> i64 {
    let n = time::OffsetDateTime::now_utc();
    n.unix_timestamp() * 1000 + i64::from(n.millisecond())
}

pub(crate) fn iso_ms(ms: i64) -> String {
    let dt = time::OffsetDateTime::from_unix_timestamp(ms.div_euclid(1000))
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.year(),
        u8::from(dt.month()),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        ms.rem_euclid(1000)
    )
}

pub(crate) fn wall_ms(ms: i64) -> String {
    iso_ms(ms).trim_end_matches('Z').to_string()
}

/// Node formatDhakaDate: YYYY-MM-DD in Asia/Dhaka.
pub(crate) fn dhaka_date(ms: i64) -> String {
    let dt = time::OffsetDateTime::from_unix_timestamp((ms + DHAKA_OFFSET_MS).div_euclid(1000))
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}",
        dt.year(),
        u8::from(dt.month()),
        dt.day()
    )
}

/// Node startOfDhakaMonth: UTC instant of Dhaka YYYY-MM-01 00:00.
pub(crate) fn start_of_dhaka_month_ms(now: i64) -> i64 {
    let dt = time::OffsetDateTime::from_unix_timestamp((now + DHAKA_OFFSET_MS).div_euclid(1000))
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    let first = time::Date::from_calendar_date(dt.year(), dt.month(), 1).unwrap_or(dt.date());
    let midnight = time::OffsetDateTime::new_utc(first, time::Time::MIDNIGHT);
    midnight.unix_timestamp() * 1000 - DHAKA_OFFSET_MS
}

/// Node wholeDaysBetween: floor, never negative.
pub(crate) fn whole_days_between(from_ms: i64, to_ms: i64) -> i64 {
    ((to_ms - from_ms).div_euclid(DAY_MS)).max(0)
}

/// Node coerceLimit: finite non-negative number -> floor, else
/// null (unlimited). JSON numbers only.
pub(crate) fn coerce_limit(v: Option<&Value>) -> Option<Decimal> {
    non_negative_number(v).map(|d| d.trunc())
}

// ── pricing document (lenient read parse) ──────────────────────

#[derive(Debug, Clone)]
pub(crate) struct Metering {
    pub metric: String,
    pub included: Decimal,
    pub rate_per_unit: Decimal,
    pub minimum_monthly: Option<Decimal>,
    /// Parsed for document parity; close-out bills the period window.
    #[allow(dead_code)]
    pub window: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct FeaturePrice {
    pub feature_key: String,
    pub amount: Decimal,
    pub period: String,
    pub period_days: Option<Decimal>,
    pub included: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct PricedLimit {
    pub limit_key: String,
    pub included: Decimal,
    pub unit_price: Decimal,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct PricingDoc {
    pub base_fee: Option<(Decimal, String)>,
    pub billing_cycle: Option<String>,
    pub metering: Option<Metering>,
    pub feature_prices: Vec<FeaturePrice>,
    pub meters: Vec<Metering>,
    pub priced_limits: Vec<PricedLimit>,
}

fn parse_metering(obj: &Map<String, Value>) -> Metering {
    Metering {
        metric: js_string(obj.get("metric")),
        included: non_negative_int(obj.get("included")).unwrap_or(Decimal::ZERO),
        rate_per_unit: non_negative_number(obj.get("ratePerUnit")).unwrap_or(Decimal::ZERO),
        minimum_monthly: non_negative_number(obj.get("minimumMonthly")),
        window: obj
            .get("window")
            .and_then(Value::as_str)
            .filter(|w| ["BILLING_PERIOD", "CALENDAR_MONTH"].contains(w))
            .map(str::to_string),
    }
}

/// Node parsePricingDocument: lenient, never throws. Components
/// the close-out engine never reads (oneTimeFees/overLimit/
/// blocking/freeMonths) are dropped.
pub(crate) fn parse_pricing_document(value: &Value) -> PricingDoc {
    let mut doc = PricingDoc::default();
    let Some(obj) = value.as_object() else {
        return doc;
    };
    if let Some(base) = obj.get("baseFee").and_then(Value::as_object) {
        let currency = base
            .get("currency")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("BDT")
            .to_string();
        doc.base_fee = Some((
            non_negative_number(base.get("amount")).unwrap_or(Decimal::ZERO),
            currency,
        ));
    }
    if let Some(cycle) = obj.get("billingCycle").and_then(Value::as_str)
        && ["MONTHLY", "YEARLY", "WEEKLY_7D"].contains(&cycle)
    {
        doc.billing_cycle = Some(cycle.to_string());
    }
    if let Some(metering) = obj.get("metering").and_then(Value::as_object) {
        doc.metering = Some(parse_metering(metering));
    }
    if let Some(items) = obj.get("featurePrices").and_then(Value::as_array) {
        for item in items {
            let Some(entry) = item.as_object() else {
                continue;
            };
            let (Some(key), Some(amount), Some(period)) = (
                entry.get("featureKey").and_then(Value::as_str),
                non_negative_number(entry.get("amount")),
                entry
                    .get("period")
                    .and_then(Value::as_str)
                    .filter(|p| ["MONTHLY", "YEARLY", "ONE_TIME", "CUSTOM_DAYS"].contains(p)),
            ) else {
                continue;
            };
            doc.feature_prices.push(FeaturePrice {
                feature_key: key.to_string(),
                amount,
                period: period.to_string(),
                // Node preserves periodDays verbatim and the engine
                // coerces via Math.max; only a JSON number can
                // carry a real day count here.
                period_days: dec_of_number(entry.get("periodDays")),
                included: entry.get("included").and_then(Value::as_bool) == Some(true),
            });
        }
    }
    if let Some(items) = obj.get("meters").and_then(Value::as_array) {
        for item in items {
            let Some(entry) = item.as_object() else {
                continue;
            };
            let metric = js_string(entry.get("metric"));
            if !is_meter_key(&metric) || non_negative_number(entry.get("ratePerUnit")).is_none() {
                continue;
            }
            doc.meters.push(parse_metering(entry));
        }
    }
    if let Some(items) = obj.get("pricedLimits").and_then(Value::as_array) {
        for item in items {
            let Some(entry) = item.as_object() else {
                continue;
            };
            let (Some(key), Some(included), Some(unit_price)) = (
                entry
                    .get("limitKey")
                    .and_then(Value::as_str)
                    .filter(|k| is_limit_key(k)),
                non_negative_int(entry.get("included")),
                non_negative_number(entry.get("unitPrice")),
            ) else {
                continue;
            };
            doc.priced_limits.push(PricedLimit {
                limit_key: key.to_string(),
                included,
                unit_price,
            });
        }
    }
    doc
}

/// Node resolveVersionPricing: absent baseFee falls back to the
/// version price column (never bill a legacy version at 0).
pub(crate) fn resolve_version_pricing(
    pricing: &Value,
    price_text: &str,
    currency: &str,
) -> PricingDoc {
    let mut doc = parse_pricing_document(pricing);
    if doc.base_fee.is_none() {
        let amount = dec_of_text(price_text)
            .filter(|d| *d >= Decimal::ZERO)
            .unwrap_or(Decimal::ZERO);
        let currency = if currency.is_empty() { "BDT" } else { currency };
        doc.base_fee = Some((amount, currency.to_string()));
    }
    doc
}

#[derive(Debug, Clone)]
pub(crate) struct Sources {
    pub base_fee: String,
    pub rate_per_unit: String,
    pub minimum_monthly: String,
}

impl Default for Sources {
    fn default() -> Self {
        Self {
            base_fee: "plan".to_string(),
            rate_per_unit: "plan".to_string(),
            minimum_monthly: "plan".to_string(),
        }
    }
}

/// Node resolveEffectivePricing: purchases first (latest wins),
/// then tenant overrides.
pub(crate) fn resolve_effective_pricing(
    version_pricing: PricingDoc,
    overrides: &[(String, Decimal)],
    rate_tier_purchases: &[(String, Decimal)],
) -> (PricingDoc, Sources) {
    let mut pricing = version_pricing;
    let mut sources = Sources::default();
    for (fee_key, rate) in rate_tier_purchases {
        if let Some(metering) = &mut pricing.metering {
            metering.rate_per_unit = *rate;
            sources.rate_per_unit = format!("purchase:{fee_key}");
        }
    }
    for (key, value) in overrides {
        if *value < Decimal::ZERO {
            continue;
        }
        if key == "base_fee" {
            let currency = pricing
                .base_fee
                .as_ref()
                .map(|(_, c)| c.clone())
                .unwrap_or_else(|| "BDT".to_string());
            pricing.base_fee = Some((*value, currency));
            sources.base_fee = "override".to_string();
            continue;
        }
        if let Some(feature_key) = key.strip_prefix("feature:") {
            let existing = pricing
                .feature_prices
                .iter()
                .find(|e| e.feature_key == feature_key)
                .cloned();
            pricing
                .feature_prices
                .retain(|e| e.feature_key != feature_key);
            pricing.feature_prices.push(FeaturePrice {
                feature_key: feature_key.to_string(),
                amount: *value,
                period: existing
                    .as_ref()
                    .map(|e| e.period.clone())
                    .unwrap_or_else(|| "MONTHLY".to_string()),
                period_days: existing.as_ref().and_then(|e| e.period_days),
                included: *value == Decimal::ZERO || existing.as_ref().is_some_and(|e| e.included),
            });
            continue;
        }
        if key == "per_order_rate"
            && let Some(metering) = &mut pricing.metering
        {
            metering.rate_per_unit = *value;
            sources.rate_per_unit = "override".to_string();
        }
        if key == "minimum_monthly"
            && let Some(metering) = &mut pricing.metering
        {
            metering.minimum_monthly = Some(*value);
            sources.minimum_monthly = "override".to_string();
        }
    }
    (pricing, sources)
}

// ── pricing engine ─────────────────────────────────────────────

#[derive(Debug, Clone)]
pub(crate) struct ResolvedAddOn {
    pub name: String,
    pub base_fee: Decimal,
    pub catalog_fee: Decimal,
    pub price_overridden: bool,
    pub metering: Option<Metering>,
    pub features: Vec<String>,
    pub period: Option<String>,
    pub period_days: Option<Decimal>,
    pub included_in_package: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct EngineLine {
    pub description: String,
    pub unit_price_poisha: i128,
}

#[derive(Debug)]
pub(crate) struct EngineOutput {
    pub lines: Vec<EngineLine>,
    /// Sum of line poisha; retained for trace/debug parity.
    #[allow(dead_code)]
    pub total_poisha: i128,
    pub trace: Value,
}

fn period_days_of(period: &str, period_days: Option<Decimal>) -> Option<Decimal> {
    match period {
        "ONE_TIME" => None,
        "YEARLY" => dec_of_text("365.25"),
        "CUSTOM_DAYS" => Some(
            period_days
                .unwrap_or_else(|| Decimal::from(30))
                .max(Decimal::ONE),
        ),
        _ => dec_of_text("30.4375"),
    }
}

fn js_round(d: Decimal) -> Decimal {
    // Math.round: half toward +infinity. Values here are >= 0.
    d.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
}

fn fee_for_plan_period(
    amount: Decimal,
    period: &str,
    period_days: Option<Decimal>,
    plan_period_days: Decimal,
) -> Decimal {
    let Some(days) = period_days_of(period, period_days) else {
        return Decimal::ZERO;
    };
    if period == "MONTHLY"
        && plan_period_days >= Decimal::from(28)
        && plan_period_days <= Decimal::from(31)
    {
        return round2_dec(amount);
    }
    if period == "YEARLY"
        && plan_period_days >= Decimal::from(365)
        && plan_period_days <= Decimal::from(366)
    {
        return round2_dec(amount);
    }
    if period == "CUSTOM_DAYS" && js_round(plan_period_days) == js_round(days) {
        return round2_dec(amount);
    }
    if plan_period_days <= Decimal::ZERO {
        return round2_dec(amount);
    }
    round2_dec(amount * plan_period_days / days)
}

fn usage_lookup(usage: &[(String, Decimal)], key: &str) -> Option<Decimal> {
    usage.iter().rev().find(|(k, _)| k == key).map(|(_, v)| *v)
}

struct MeteredComponent {
    lines: Vec<EngineLine>,
    billable_units: Decimal,
    metered_charge: Decimal,
    minimum_applied: Decimal,
    used_trace: Decimal,
}

fn metered_component(
    metering: &Metering,
    usage: &[(String, Decimal)],
    label: &str,
    minimum_factor: Option<(i64, i64)>,
) -> Result<MeteredComponent, String> {
    if !is_meter_key(&metering.metric) {
        return Err(format!("Unknown meter key \"{}\"", metering.metric));
    }
    let used = usage_lookup(usage, &metering.metric)
        .filter(|d| *d >= Decimal::ZERO)
        .ok_or_else(|| {
            format!(
                "No usage reading for meter \"{}\" — refusing to bill from a guessed number",
                metering.metric
            )
        })?;
    let float_meter = metering.metric == "storage_gb_months";
    let counted = if float_meter { used } else { used.trunc() };
    let billable_units = (counted - metering.included).max(Decimal::ZERO);
    let metered_charge = round2_dec(billable_units * metering.rate_per_unit);
    let full_minimum = metering.minimum_monthly.unwrap_or(Decimal::ZERO);
    let minimum_applied = match minimum_factor {
        Some((used_days, total_days)) => {
            round2_dec(full_minimum * Decimal::from(used_days) / Decimal::from(total_days.max(1)))
        }
        None => round2_dec(full_minimum),
    };
    let metered_total = minimum_applied.max(metered_charge);
    let mut lines = Vec::new();
    if metered_charge > Decimal::ZERO {
        let used_text = if float_meter {
            dec_js_string(round2_dec(used))
        } else {
            dec_js_string(used.trunc())
        };
        lines.push(EngineLine {
            description: format!(
                "{label}: {used_text} × ৳{} ({} included)",
                dec_js_string(metering.rate_per_unit),
                dec_js_string(metering.included)
            ),
            unit_price_poisha: poisha_of(metered_charge),
        });
    }
    if metered_total > metered_charge {
        let description = if label.starts_with("Orders") {
            "Minimum monthly billing adjustment".to_string()
        } else {
            format!("{label} — minimum billing adjustment")
        };
        lines.push(EngineLine {
            description,
            unit_price_poisha: poisha_of(metered_total - metered_charge),
        });
    }
    Ok(MeteredComponent {
        lines,
        billable_units,
        metered_charge,
        minimum_applied,
        used_trace: counted,
    })
}

pub(crate) struct EngineInput<'a> {
    pub pricing: &'a PricingDoc,
    pub sources: &'a Sources,
    pub add_ons: &'a [ResolvedAddOn],
    pub usage: &'a [(String, Decimal)],
    pub held_limits: Option<&'a [(String, Decimal)]>,
    pub period_start_ms: i64,
    pub period_end_ms: i64,
    pub plan_name: &'a str,
    pub interval_label: &'a str,
    pub period_label: String,
    pub minimum_factor: Option<(i64, i64)>,
}

/// Node PricingEngine.compute. Engine errors are plain Errors in
/// Node (unhandled 500, message in logs only); here the message
/// rides the 500 body so an operator can see why billing refused
/// — fail-closed either way, never a guessed number.
pub(crate) fn engine_compute(input: &EngineInput) -> Result<EngineOutput, ApiError> {
    let pricing = input.pricing;
    let mut lines: Vec<EngineLine> = Vec::new();
    let mut trace = Map::new();
    trace.insert("planName".into(), json!(input.plan_name));
    trace.insert(
        "period".into(),
        json!({
            "start": iso_ms(input.period_start_ms),
            "end": iso_ms(input.period_end_ms),
        }),
    );
    let base_fee = pricing
        .base_fee
        .as_ref()
        .map(|(amount, _)| *amount)
        .unwrap_or(Decimal::ZERO);
    trace.insert(
        "baseFee".into(),
        json!({"value": dec_json(base_fee), "source": input.sources.base_fee}),
    );
    if let Some(cycle) = &pricing.billing_cycle {
        trace.insert("billingCycle".into(), json!(cycle));
    }
    if let Some((used_days, total_days)) = input.minimum_factor {
        let factor = used_days as f64 / total_days.max(1) as f64;
        trace.insert(
            "minimumProrationFactor".into(),
            serde_json::Number::from_f64(factor).map_or(Value::Null, Value::Number),
        );
    }
    if base_fee > Decimal::ZERO {
        lines.push(EngineLine {
            description: format!(
                "{} subscription — {} ({})",
                input.plan_name, input.interval_label, input.period_label
            ),
            unit_price_poisha: poisha_of(base_fee),
        });
    }

    let mut trace_usage = Map::new();
    if let Some(metering) = &pricing.metering {
        let component = metered_component(metering, input.usage, "Orders", input.minimum_factor)
            .map_err(|m| ApiError(HttpError::new(500, m)))?;
        lines.extend(component.lines);
        trace.insert(
            "ratePerUnit".into(),
            json!({
                "value": dec_json(metering.rate_per_unit),
                "source": input.sources.rate_per_unit,
            }),
        );
        trace.insert(
            "minimumMonthly".into(),
            json!({
                "value": metering.minimum_monthly.map(dec_json),
                "source": input.sources.minimum_monthly,
            }),
        );
        trace.insert("minimumApplied".into(), dec_json(component.minimum_applied));
        trace.insert("included".into(), dec_json(metering.included));
        trace_usage.insert(metering.metric.clone(), dec_json(component.used_trace));
        trace.insert("billableUnits".into(), dec_json(component.billable_units));
        trace.insert("meteredCharge".into(), dec_json(component.metered_charge));
    }
    for meter in &pricing.meters {
        let label = meter.metric.replace('_', " ");
        let component = metered_component(meter, input.usage, &label, input.minimum_factor)
            .map_err(|m| ApiError(HttpError::new(500, m)))?;
        lines.extend(component.lines);
        trace_usage.insert(meter.metric.clone(), dec_json(component.used_trace));
    }
    if !trace_usage.is_empty() {
        trace.insert("usage".into(), Value::Object(trace_usage));
    }

    let plan_period_days =
        Decimal::from(input.period_end_ms - input.period_start_ms) / Decimal::from(DAY_MS);
    let mut add_on_traces: Vec<Value> = Vec::new();
    for add_on in input.add_ons {
        let mut amount = add_on.base_fee;
        let mut period = add_on
            .period
            .clone()
            .unwrap_or_else(|| "MONTHLY".to_string());
        let mut period_days = add_on.period_days;
        let mut price_source = if add_on.period.is_some() {
            "catalog"
        } else {
            "catalog-plan-period"
        }
        .to_string();
        let override_entry = pricing
            .feature_prices
            .iter()
            .find(|entry| add_on.features.contains(&entry.feature_key));
        if add_on.price_overridden {
            price_source = "tenant-override".to_string();
        } else if add_on.included_in_package || override_entry.is_some_and(|e| e.included) {
            amount = Decimal::ZERO;
            price_source = "included-in-package".to_string();
        } else if let Some(entry) = override_entry {
            amount = entry.amount;
            period = entry.period.clone();
            period_days = entry.period_days;
            price_source = "package".to_string();
        }
        let fee = if price_source == "catalog-plan-period" {
            round2_dec(amount)
        } else {
            fee_for_plan_period(amount, &period, period_days, plan_period_days)
        };
        if period == "ONE_TIME"
            && price_source != "included-in-package"
            && price_source != "tenant-override"
        {
            price_source = "one-time".to_string();
        }
        let mut add_on_trace = Map::new();
        add_on_trace.insert("name".into(), json!(add_on.name));
        add_on_trace.insert("baseFee".into(), dec_json(fee));
        add_on_trace.insert(
            "catalogFee".into(),
            dec_json(round2_dec(add_on.catalog_fee)),
        );
        add_on_trace.insert("priceSource".into(), json!(price_source));
        add_on_trace.insert("period".into(), json!(period));
        if fee > Decimal::ZERO {
            lines.push(EngineLine {
                description: format!(
                    "{} — {} ({})",
                    add_on.name, input.interval_label, input.period_label
                ),
                unit_price_poisha: poisha_of(fee),
            });
        }
        if let Some(metering) = &add_on.metering {
            let label = format!("{} — orders", add_on.name);
            let component = metered_component(metering, input.usage, &label, input.minimum_factor)
                .map_err(|m| ApiError(HttpError::new(500, m)))?;
            lines.extend(component.lines);
            add_on_trace.insert("usage".into(), dec_json(component.used_trace));
            add_on_trace.insert(
                "ratePerUnit".into(),
                json!({
                    "value": dec_json(metering.rate_per_unit),
                    "source": format!("addon:{}", add_on.name),
                }),
            );
            add_on_trace.insert(
                "minimumMonthly".into(),
                json!({
                    "value": metering.minimum_monthly.map(dec_json),
                    "source": format!("addon:{}", add_on.name),
                }),
            );
            add_on_trace.insert("meteredCharge".into(), dec_json(component.metered_charge));
        }
        add_on_traces.push(Value::Object(add_on_trace));
    }
    if !add_on_traces.is_empty() {
        trace.insert("addOns".into(), Value::Array(add_on_traces));
    }

    if !pricing.priced_limits.is_empty() {
        let mut traces: Vec<Value> = Vec::new();
        let mut priced_total = Decimal::ZERO;
        for limit in &pricing.priced_limits {
            let held_raw = input
                .held_limits
                .and_then(|held| usage_lookup(held, &limit.limit_key))
                .filter(|d| *d >= Decimal::ZERO)
                .ok_or_else(|| {
                    ApiError(HttpError::new(
                        500,
                        format!(
                            "No held reading for priced limit \"{}\" — refusing to bill from a guessed number",
                            limit.limit_key
                        ),
                    ))
                })?;
            let held = held_raw.trunc();
            let excess = (held - limit.included).max(Decimal::ZERO);
            let fee = round2_dec(excess * limit.unit_price);
            priced_total = round2_dec(priced_total + fee);
            if fee > Decimal::ZERO {
                let label = if limit.limit_key == "staff_users" {
                    "Extra staff seat".to_string()
                } else {
                    format!("Extra {}", limit.limit_key)
                };
                lines.push(EngineLine {
                    description: format!(
                        "{label}: ({}−{}) × ৳{}",
                        dec_js_string(held),
                        dec_js_string(limit.included),
                        dec_js_string(limit.unit_price)
                    ),
                    unit_price_poisha: poisha_of(fee),
                });
            }
            traces.push(json!({
                "limitKey": limit.limit_key,
                "included": dec_json(limit.included),
                "held": dec_json(held),
                "excess": dec_json(excess),
                "unitPrice": dec_json(limit.unit_price),
                "fee": dec_json(fee),
            }));
        }
        trace.insert("pricedLimits".into(), Value::Array(traces));
        trace.insert("pricedLimitTotal".into(), dec_json(priced_total));
    }

    trace.insert("includedUnitsRollover".into(), json!(false));
    let total_poisha: i128 = lines.iter().map(|l| l.unit_price_poisha).sum();
    Ok(EngineOutput {
        lines,
        total_poisha,
        trace: Value::Object(trace),
    })
}

// ── tenant-backend usage fetch + parse ─────────────────────────

fn ordered_insert(entries: &mut Vec<(String, Decimal)>, key: &str, value: Decimal) {
    if let Some(slot) = entries.iter_mut().find(|(k, _)| k == key) {
        slot.1 = value;
    } else {
        entries.push((key.to_string(), value));
    }
}

/// GET {tenant backend}/internal/usage (Node fetchPeriodUsage /
/// refreshTenant transport): 502 shapes verbatim, secret from
/// env, 10s timeout, external to any tx.
pub(crate) async fn fetch_usage_payload(
    tenant_id: &str,
    slug: &str,
    window: Option<(i64, i64)>,
) -> Result<Value, ApiError> {
    let secret = crate::proxy::internal_secret().ok_or_else(|| {
        bad_gateway("INTERNAL_SERVICE_SECRET is not configured; tenant usage is unavailable")
    })?;
    let mut url = format!(
        "{}/internal/usage?tenantId={}&slug={}",
        crate::proxy::api_base(),
        crate::proxy::encode_component(tenant_id),
        crate::proxy::encode_component(slug)
    );
    if let Some((from_ms, to_ms)) = window {
        url.push_str(&format!(
            "&from={}&to={}",
            crate::proxy::encode_component(&iso_ms(from_ms)),
            crate::proxy::encode_component(&iso_ms(to_ms))
        ));
    }
    let response = crate::proxy::forward(
        "GET",
        &url,
        &[("x-platform-service-token", secret)],
        None,
        Duration::from_millis(10_000),
    )
    .await
    .map_err(|e| bad_gateway(format!("Tenant usage fetch failed: {e}")))?;
    if !(200..300).contains(&response.status) {
        let text = String::from_utf8_lossy(&response.body);
        let suffix: String = text.chars().take(300).collect();
        return Err(bad_gateway(if suffix.is_empty() {
            format!("Tenant usage HTTP {}", response.status)
        } else {
            format!("Tenant usage HTTP {}: {suffix}", response.status)
        }));
    }
    let payload: Value = serde_json::from_slice(&response.body)
        .map_err(|_| bad_gateway("Tenant usage returned invalid JSON"))?;
    if !payload
        .get("limits")
        .is_some_and(|limits| limits.is_array())
    {
        return Err(bad_gateway("Tenant usage payload has no limits"));
    }
    Ok(payload)
}

fn parse_limit_rows(payload: &Value) -> Vec<(String, Decimal)> {
    let mut captured: Vec<(String, Decimal)> = Vec::new();
    if let Some(rows) = payload.get("limits").and_then(Value::as_array) {
        for row in rows {
            let Some(obj) = row.as_object() else { continue };
            let Some(key) = obj.get("key").and_then(Value::as_str) else {
                continue;
            };
            if !is_limit_key(key) {
                continue;
            }
            let Some(used) = non_negative_number(obj.get("used")) else {
                continue;
            };
            ordered_insert(&mut captured, key, used.trunc());
        }
    }
    captured
}

fn parse_meter_rows(payload: &Value, allowed: &[&str]) -> Vec<(String, Decimal)> {
    let mut captured: Vec<(String, Decimal)> = Vec::new();
    if let Some(rows) = payload.get("meters").and_then(Value::as_array) {
        for row in rows {
            let Some(obj) = row.as_object() else { continue };
            let Some(key) = obj.get("key").and_then(Value::as_str) else {
                continue;
            };
            if !allowed.contains(&key) {
                continue;
            }
            let Some(used) = non_negative_number(obj.get("used")) else {
                continue;
            };
            // Floats preserved (storage GB-months); engine floors
            // count meters itself.
            ordered_insert(&mut captured, key, used);
        }
    }
    captured
}

/// Node fetchPeriodUsage parse: limits floored, meters float,
/// emails_sent overwritten from the platform ledger count.
pub(crate) fn parse_period_usage(
    payload: &Value,
    emails_sent: i64,
) -> Result<Vec<(String, Decimal)>, ApiError> {
    let mut captured = parse_limit_rows(payload);
    for (key, value) in parse_meter_rows(payload, &METER_KEYS) {
        ordered_insert(&mut captured, &key, value);
    }
    ordered_insert(&mut captured, "emails_sent", Decimal::from(emails_sent));
    if captured.is_empty() {
        return Err(bad_gateway(
            "Tenant usage payload did not include any known limit counter",
        ));
    }
    Ok(captured)
}

/// Node refreshTenant parse: captured limits + extra meters /
/// order split (emails_sent is added by the caller, best-effort).
#[allow(clippy::type_complexity)]
pub(crate) fn parse_refresh_entries(
    payload: &Value,
) -> Result<(Vec<(String, Decimal)>, Vec<(String, Decimal)>), ApiError> {
    let captured = parse_limit_rows(payload);
    if captured.is_empty() {
        return Err(bad_gateway(
            "Tenant usage payload did not include any known limit counter",
        ));
    }
    let mut extra = parse_meter_rows(payload, &BACKEND_METER_KEYS);
    if let Some(breakdown) = payload.get("ordersBreakdown").and_then(Value::as_object) {
        for (field, metric) in [
            ("storefront", "orders_storefront"),
            ("imported", "orders_imported"),
            ("other", "orders_other"),
        ] {
            if let Some(value) = non_negative_number(breakdown.get(field)) {
                ordered_insert(&mut extra, metric, value.trunc());
            }
        }
    }
    Ok((captured, extra))
}

/// Platform EmailBalanceLedger SEND count in [from, to)
/// (Node emailsSentInWindowRow; tenantId binds as text).
pub(crate) async fn emails_sent_in_window(
    conn: &mut PgConnection,
    tenant_id: &str,
    from_ms: i64,
    to_ms: i64,
) -> Result<i64, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT count(*)::text FROM "EmailBalanceLedger"
           WHERE "tenantId"::text = $1::text AND kind = 'SEND'::"EmailLedgerKind"
             AND "createdAt" >= $2::timestamp
             AND "createdAt" < $3::timestamp"#,
    )
    .bind(tenant_id)
    .bind(wall_ms(from_ms))
    .bind(wall_ms(to_ms))
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row
        .and_then(|(text,)| text.parse::<i64>().ok())
        .unwrap_or(0))
}

// ── resolve subscription pricing (SQL) ─────────────────────────

pub(crate) struct ResolvedPricing {
    pub pricing: PricingDoc,
    pub sources: Sources,
    pub add_ons: Vec<ResolvedAddOn>,
}

fn string_list(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Node resolveSubscriptionPricingRow on the caller's conn.
pub(crate) async fn resolve_subscription_pricing(
    conn: &mut PgConnection,
    subscription_id: &str,
    version_pricing: &Value,
    version_price_text: &str,
    version_currency: &str,
    plan_features: &[String],
    at_ms: i64,
) -> Result<ResolvedPricing, ApiError> {
    let sub = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('tenantId', \"tenantId\") \
         FROM \"Subscription\" WHERE id = $1 LIMIT 1",
        &[Some(subscription_id.to_string())],
    )
    .await?
    .ok_or_else(|| ApiError::not_found("Subscription"))?;
    let tenant_id = sub["tenantId"].as_str().unwrap_or_default().to_string();

    let add_on_rows = fetch_json(
        conn,
        "SELECT jsonb_build_object(\
           'trialGranted', sa.\"trialGranted\", 'quantity', sa.quantity, \
           'confirmedAt', to_char(sa.\"confirmedAt\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'priceOverride', sa.\"priceOverride\"::text, \
           'intervalOverride', sa.\"intervalOverride\", \
           'intervalDaysOverride', sa.\"intervalDaysOverride\", \
           'meteringOverride', sa.\"meteringOverride\", \
           'name', a.name, 'price', a.price::text, 'metering', a.metering, \
           'features', a.features, 'interval', a.interval, \
           'intervalDays', a.\"intervalDays\") \
         FROM \"SubscriptionAddOn\" sa \
         JOIN \"AddOn\" a ON a.id = sa.\"addOnId\" \
         WHERE sa.\"subscriptionId\" = $1 \
           AND sa.\"startedAt\" <= $2::timestamp \
           AND (sa.\"endedAt\" IS NULL OR sa.\"endedAt\" > $2::timestamp) \
         ORDER BY sa.id ASC",
        &[Some(subscription_id.to_string()), Some(wall_ms(at_ms))],
    )
    .await?;
    let override_rows = fetch_json(
        conn,
        "SELECT jsonb_build_object('key', key, 'value', value::text) \
         FROM \"TenantPricingOverride\" WHERE \"tenantId\"::text = $1::text",
        &[Some(tenant_id.clone())],
    )
    .await?;
    let purchase_rows = fetch_json(
        conn,
        "SELECT jsonb_build_object('feeKey', \"feeKey\", 'effect', effect) \
         FROM \"TenantPurchase\" \
         WHERE \"tenantId\"::text = $1::text AND type = 'RATE_TIER'::\"PurchaseType\" \
           AND status = 'APPLIED'::\"PurchaseStatus\" \
         ORDER BY \"appliedAt\" ASC, id ASC",
        &[Some(tenant_id)],
    )
    .await?;

    let overrides: Vec<(String, Decimal)> = override_rows
        .iter()
        .filter_map(|row| {
            let key = row["key"].as_str()?.to_string();
            let value = dec_of_text(row["value"].as_str()?)?;
            (value >= Decimal::ZERO).then_some((key, value))
        })
        .collect();
    let purchases: Vec<(String, Decimal)> = purchase_rows
        .iter()
        .filter_map(|row| {
            let rate = dec_of_number(row["effect"].get("perOrderRate"))?;
            Some((row["feeKey"].as_str().unwrap_or_default().to_string(), rate))
        })
        .collect();
    let (pricing, sources) = resolve_effective_pricing(
        resolve_version_pricing(version_pricing, version_price_text, version_currency),
        &overrides,
        &purchases,
    );

    let mut add_ons: Vec<ResolvedAddOn> = Vec::new();
    for row in &add_on_rows {
        // Trial-granted but unconfirmed add-ons never bill.
        if row["trialGranted"].as_bool() == Some(true) && row["confirmedAt"].is_null() {
            continue;
        }
        let catalog_price =
            dec_of_text(row["price"].as_str().unwrap_or("0")).unwrap_or(Decimal::ZERO);
        let price_override = row["priceOverride"].as_str().and_then(dec_of_text);
        let interval_override = row["intervalOverride"].as_str().map(str::to_string);
        let catalog_interval = row["interval"].as_str().unwrap_or("MONTHLY").to_string();
        let interval = interval_override
            .clone()
            .unwrap_or_else(|| catalog_interval.clone());
        let interval_days = if interval_override.is_some() {
            row["intervalDaysOverride"].as_i64()
        } else {
            row["intervalDays"].as_i64()
        };
        let interval_days = if interval == "CUSTOM" {
            interval_days
        } else {
            None
        };
        let metering_value = if row["meteringOverride"].is_null() {
            &row["metering"]
        } else {
            &row["meteringOverride"]
        };
        let metering = if js_truthy(metering_value) {
            parse_pricing_document(&json!({"metering": metering_value})).metering
        } else {
            None
        };
        let quantity = dec_of_number(row.get("quantity"))
            .map(|d| d.trunc())
            .unwrap_or(Decimal::ONE)
            .max(Decimal::ONE);
        let features = string_list(&row["features"]);
        let name = row["name"].as_str().unwrap_or_default().to_string();
        let name = if quantity > Decimal::ONE {
            format!("{name} x {}", dec_js_string(quantity))
        } else {
            name
        };
        let effective_price = price_override.unwrap_or(catalog_price);
        add_ons.push(ResolvedAddOn {
            name,
            base_fee: effective_price * quantity,
            catalog_fee: catalog_price * quantity,
            price_overridden: price_override.is_some() || interval_override.is_some(),
            metering,
            included_in_package: !features.is_empty()
                && features.iter().all(|f| plan_features.contains(f)),
            features,
            period: Some(if interval == "CUSTOM" {
                "CUSTOM_DAYS".to_string()
            } else {
                interval
            }),
            period_days: interval_days.map(Decimal::from),
        });
    }

    Ok(ResolvedPricing {
        pricing,
        sources,
        add_ons,
    })
}

// ── prepare (pre-tx) + locked verification ─────────────────────

#[derive(Debug, Clone)]
pub(crate) struct CloseOut {
    pub lines: Vec<EngineLine>,
    /// Sum of line poisha; retained for trace/debug parity.
    #[allow(dead_code)]
    pub total_poisha: i128,
    pub trace: Value,
    pub period_start_ms: i64,
    pub old_plan_name: String,
}

#[derive(Debug, Clone)]
pub(crate) struct Snapshot {
    pub subscription_id: String,
    pub plan_version_id: String,
    pub period_start_ms: i64,
    pub period_end_ms: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct Prepared {
    pub now_ms: i64,
    pub required: bool,
    pub close_out: Option<CloseOut>,
    pub snapshot: Option<Snapshot>,
    pub tax_rate_text: String,
    pub tax_inclusive: bool,
}

pub(crate) struct PrepareInput<'a> {
    pub tenant_id: &'a str,
    pub plan_version_id: &'a str,
    pub effective_at: &'a str,
    pub coupon_present: bool,
}

#[allow(clippy::type_complexity)]
struct PreRead {
    slug: String,
    archived: bool,
    tax_rate_text: String,
    tax_inclusive: bool,
    subscription: Option<SubPreRead>,
}

struct SubPreRead {
    id: String,
    plan_version_id: String,
    status: String,
    period_start_ms: i64,
    period_end_ms: i64,
    old_price_text: String,
    old_currency: String,
    old_plan_name: String,
    old_pricing: Value,
    old_features: Vec<String>,
}

/// Node prepareChangePlan: validation-order pre-reads (system
/// identity), one `now`, metered close-out computed from the
/// pre-read snapshot with the usage fetch outside any tx, tax
/// snapshot. The write tx re-validates against locked rows.
pub(crate) async fn prepare_change_plan(
    state: &PlatformState,
    input: &PrepareInput<'_>,
) -> Result<Prepared, ApiError> {
    let tenant_id = input.tenant_id.to_string();
    let plan_version_id = input.plan_version_id.to_string();
    let pre = state
        .system_read("tenants.plan.change.prepare", |conn| {
            Box::pin(async move {
                let tenant: Option<(String,)> = sqlx::query_as(
                    r#"SELECT slug FROM "Tenant" WHERE id = $1 LIMIT 1"#,
                )
                .bind(&tenant_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let Some((slug,)) = tenant else {
                    return Err(ApiError::not_found("Tenant"));
                };
                let version: Option<(Option<i64>,)> = sqlx::query_as(
                    r#"SELECT (extract(epoch from ("archivedAt" AT TIME ZONE 'UTC')) * 1000)::bigint
                       FROM "PlanVersion" WHERE id = $1 LIMIT 1"#,
                )
                .bind(&plan_version_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let Some((archived_ms,)) = version else {
                    return Err(ApiError::not_found("Plan version"));
                };
                #[allow(clippy::type_complexity)]
                let sub: Option<(
                    String,
                    String,
                    String,
                    i64,
                    i64,
                    Option<String>,
                    Option<String>,
                    Option<String>,
                    Option<Value>,
                    Option<Value>,
                )> = sqlx::query_as(
                    r#"SELECT s.id, s."planVersionId", s.status::text,
                         (extract(epoch from (s."currentPeriodStart" AT TIME ZONE 'UTC')) * 1000)::bigint,
                         (extract(epoch from (s."currentPeriodEnd" AT TIME ZONE 'UTC')) * 1000)::bigint,
                         pv.price::text, pv.currency, p.name, pv.pricing, to_jsonb(pv.features)
                       FROM "Subscription" s
                       LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId"
                       LEFT JOIN "Plan" p ON p.id = pv."planId"
                       WHERE s."tenantId"::text = $1::text LIMIT 1"#,
                )
                .bind(&tenant_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
                let tax = crate::settings::repo::setting_value(conn, "tax").await?;
                let tax = match &tax {
                    Value::String(text) => {
                        serde_json::from_str::<Value>(text).unwrap_or(Value::Null)
                    }
                    other => other.clone(),
                };
                let tax_rate_text = match tax.get("ratePercent") {
                    Some(Value::Number(n)) => n.to_string(),
                    _ => "0".to_string(),
                };
                let tax_inclusive =
                    tax.get("inclusive").and_then(Value::as_bool) == Some(true);
                Ok(PreRead {
                    slug,
                    archived: archived_ms.is_some(),
                    tax_rate_text,
                    tax_inclusive,
                    subscription: sub.map(
                        |(
                            id,
                            pv_id,
                            status,
                            start,
                            end,
                            price,
                            currency,
                            name,
                            pricing,
                            features,
                        )| SubPreRead {
                            id,
                            plan_version_id: pv_id,
                            status,
                            period_start_ms: start,
                            period_end_ms: end,
                            old_price_text: price.unwrap_or_else(|| "0".to_string()),
                            old_currency: currency.unwrap_or_else(|| "BDT".to_string()),
                            old_plan_name: name.unwrap_or_default(),
                            old_pricing: pricing.unwrap_or(Value::Null),
                            old_features: features
                                .as_ref()
                                .map(string_list)
                                .unwrap_or_default(),
                        },
                    ),
                })
            })
        })
        .await?;
    if pre.archived {
        return Err(bad("This plan version is archived"));
    }
    let now = now_ms();
    if input.effective_at == "next_period" && input.coupon_present {
        return Err(bad(
            "A coupon plan change must apply immediately, not next period",
        ));
    }
    if input.effective_at == "next_period" {
        match &pre.subscription {
            None => {
                return Err(bad(
                    "This tenant has no subscription to schedule a plan change for",
                ));
            }
            Some(s) if s.status == "CANCELLED" => {
                return Err(bad("This subscription is cancelled"));
            }
            _ => {}
        }
    }

    let mut prepared = Prepared {
        now_ms: now,
        required: false,
        close_out: None,
        snapshot: None,
        tax_rate_text: pre.tax_rate_text,
        tax_inclusive: pre.tax_inclusive,
    };
    let Some(sub) = &pre.subscription else {
        return Ok(prepared);
    };
    let old_doc = parse_pricing_document(&sub.old_pricing);
    let required = input.effective_at == "immediate"
        && old_doc.metering.is_some()
        && sub.status != "TRIAL"
        && sub.period_end_ms > now;
    if !required {
        return Ok(prepared);
    }
    prepared.required = true;
    // Snapshot is kept even when the computed total is 0 (Node
    // drops it then and skips the drift check) — money-safe
    // tightening, flagged in the lane report.
    prepared.snapshot = Some(Snapshot {
        subscription_id: sub.id.clone(),
        plan_version_id: sub.plan_version_id.clone(),
        period_start_ms: sub.period_start_ms,
        period_end_ms: sub.period_end_ms,
    });

    let subscription_id = sub.id.clone();
    let old_pricing = sub.old_pricing.clone();
    let old_price_text = sub.old_price_text.clone();
    let old_currency = sub.old_currency.clone();
    let old_features = sub.old_features.clone();
    let resolve_at = now_ms();
    let resolved = state
        .system_read("pricing.resolve-subscription", |conn| {
            Box::pin(async move {
                resolve_subscription_pricing(
                    conn,
                    &subscription_id,
                    &old_pricing,
                    &old_price_text,
                    &old_currency,
                    &old_features,
                    resolve_at,
                )
                .await
            })
        })
        .await?;

    let payload =
        fetch_usage_payload(input.tenant_id, &pre.slug, Some((sub.period_start_ms, now))).await?;
    let tenant_id_owned = input.tenant_id.to_string();
    let period_start = sub.period_start_ms;
    let emails = state
        .system_read("pricing.fetch-period-usage", |conn| {
            Box::pin(async move {
                emails_sent_in_window(conn, &tenant_id_owned, period_start, now).await
            })
        })
        .await?;
    let usage = parse_period_usage(&payload, emails)?;

    let mut pricing = resolved.pricing;
    pricing.base_fee = Some((Decimal::ZERO, "BDT".to_string()));
    // Add-on base fees are zeroed for close-out; a package
    // featurePrices override can still bill (Node quirk, kept).
    let add_ons: Vec<ResolvedAddOn> = resolved
        .add_ons
        .into_iter()
        .map(|mut add_on| {
            add_on.base_fee = Decimal::ZERO;
            add_on
        })
        .collect();
    let total_days = whole_days_between(sub.period_start_ms, sub.period_end_ms).max(1);
    let used_days = whole_days_between(sub.period_start_ms, now);
    let computed = engine_compute(&EngineInput {
        pricing: &pricing,
        sources: &resolved.sources,
        add_ons: &add_ons,
        usage: &usage,
        held_limits: None,
        period_start_ms: sub.period_start_ms,
        period_end_ms: now,
        plan_name: &sub.old_plan_name,
        interval_label: "metered usage",
        period_label: format!("{} to {}", dhaka_date(sub.period_start_ms), dhaka_date(now)),
        minimum_factor: Some((used_days, total_days)),
    })?;
    if computed.total_poisha > 0 {
        prepared.close_out = Some(CloseOut {
            lines: computed.lines,
            total_poisha: computed.total_poisha,
            trace: computed.trace,
            period_start_ms: sub.period_start_ms,
            old_plan_name: sub.old_plan_name.clone(),
        });
    }
    Ok(prepared)
}

/// Locked-row verification inside the write tx. Returns whether
/// a usage invoice must be minted. `required_now` is recomputed
/// from the locked subscription (Node changePlanRow).
pub(crate) fn check_locked(
    prepared: Option<&Prepared>,
    required_now: bool,
    locked: Option<(&str, &str, i64, i64)>,
) -> Result<bool, ApiError> {
    if !required_now {
        return Ok(false);
    }
    let Some(prepared) = prepared.filter(|p| p.required) else {
        return Err(conflict(
            "Metered close-out must be prepared before the plan-change transaction — please retry",
        ));
    };
    let drifted = match (&prepared.snapshot, locked) {
        (Some(snapshot), Some((id, pv_id, start, end))) => {
            snapshot.subscription_id != id
                || snapshot.plan_version_id != pv_id
                || snapshot.period_start_ms != start
                || snapshot.period_end_ms != end
        }
        _ => true,
    };
    if drifted {
        return Err(conflict(
            "Subscription changed while the plan change was being prepared — please retry",
        ));
    }
    Ok(prepared.close_out.is_some())
}

/// Whether the locked state requires a metered close-out.
pub(crate) fn close_out_required(
    effective_at: &str,
    old_pricing: &Value,
    status: &str,
    period_end_ms: i64,
    now: i64,
) -> bool {
    effective_at == "immediate"
        && parse_pricing_document(old_pricing).metering.is_some()
        && status != "TRIAL"
        && period_end_ms > now
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn dec(text: &str) -> Decimal {
        Decimal::from_str(text).unwrap()
    }

    #[test]
    fn dhaka_dates_and_month_start() {
        // 2026-12-31T19:00:00Z is 2027-01-01 01:00 in Dhaka.
        let ms = 1_798_761_600_000; // 2027-01-01T00:00:00Z approx check below via iso
        assert_eq!(dhaka_date(ms), "2027-01-01");
        let start = start_of_dhaka_month_ms(ms);
        assert_eq!(dhaka_date(start), "2027-01-01");
        assert_eq!(iso_ms(start), "2026-12-31T18:00:00.000Z");
        assert_eq!(whole_days_between(0, DAY_MS - 1), 0);
        assert_eq!(whole_days_between(0, DAY_MS), 1);
        assert_eq!(whole_days_between(DAY_MS, 0), 0);
    }

    #[test]
    fn parse_document_lenient() {
        let doc = parse_pricing_document(&json!({
            "baseFee": {"amount": -5, "currency": ""},
            "billingCycle": "WEEKLY_7D",
            "metering": {"metric": 42, "included": 2.5, "ratePerUnit": "3",
                         "minimumMonthly": -1, "window": "NOPE"},
            "meters": [
                {"metric": "swu", "ratePerUnit": 0.5},
                {"metric": "bogus", "ratePerUnit": 1},
                {"metric": "swu", "ratePerUnit": -1}
            ],
            "featurePrices": [
                {"featureKey": "pos", "amount": 100, "period": "MONTHLY"},
                {"featureKey": "x", "amount": 1, "period": "DAILY"}
            ],
            "pricedLimits": [
                {"limitKey": "staff_users", "included": 5, "unitPrice": 120},
                {"limitKey": "bogus", "included": 1, "unitPrice": 1}
            ]
        }));
        assert_eq!(doc.base_fee, Some((Decimal::ZERO, "BDT".to_string())));
        assert_eq!(doc.billing_cycle.as_deref(), Some("WEEKLY_7D"));
        let metering = doc.metering.unwrap();
        assert_eq!(metering.metric, "42");
        assert_eq!(metering.included, Decimal::ZERO);
        assert_eq!(metering.rate_per_unit, Decimal::ZERO);
        assert_eq!(metering.minimum_monthly, None);
        assert_eq!(doc.meters.len(), 1);
        assert_eq!(doc.feature_prices.len(), 1);
        assert_eq!(doc.priced_limits.len(), 1);
        assert!(parse_pricing_document(&json!("nope")).metering.is_none());
        assert!(
            parse_pricing_document(&json!({"metering": "x"}))
                .metering
                .is_none()
        );
    }

    #[test]
    fn resolve_effective_order() {
        let version = resolve_version_pricing(
            &json!({
                "metering": {"metric": "orders_per_month", "included": 10,
                             "ratePerUnit": 2, "minimumMonthly": 500},
                "featurePrices": [
                    {"featureKey": "pos", "amount": 300, "period": "YEARLY",
                     "included": false}
                ]
            }),
            "1000.00",
            "BDT",
        );
        let (pricing, sources) = resolve_effective_pricing(
            version,
            &[
                ("per_order_rate".into(), dec("1.5")),
                ("feature:pos".into(), dec("0")),
                ("base_fee".into(), dec("800")),
                ("minimum_monthly".into(), dec("-4")),
            ],
            &[("tier-a".into(), dec("1.2")), ("tier-b".into(), dec("1.1"))],
        );
        let metering = pricing.metering.unwrap();
        assert_eq!(metering.rate_per_unit, dec("1.5")); // override > purchase
        assert_eq!(sources.rate_per_unit, "override");
        assert_eq!(metering.minimum_monthly, Some(dec("500"))); // negative skipped
        assert_eq!(pricing.base_fee.unwrap().0, dec("800"));
        let pos = &pricing.feature_prices[0];
        assert_eq!(pos.period, "YEARLY");
        assert!(pos.included); // 0 override = included
    }

    fn close_out_doc() -> PricingDoc {
        parse_pricing_document(&json!({
            "baseFee": {"amount": 0, "currency": "BDT"},
            "metering": {"metric": "orders_per_month", "included": 100,
                         "ratePerUnit": 1.5, "minimumMonthly": 900}
        }))
    }

    #[test]
    fn engine_metered_minimum_prorated() {
        let doc = close_out_doc();
        let usage = vec![("orders_per_month".to_string(), dec("150.9"))];
        let out = engine_compute(&EngineInput {
            pricing: &doc,
            sources: &Sources::default(),
            add_ons: &[],
            usage: &usage,
            held_limits: None,
            period_start_ms: 0,
            period_end_ms: 10 * DAY_MS,
            plan_name: "Growth",
            interval_label: "metered usage",
            period_label: "1970-01-01 to 1970-01-11".into(),
            minimum_factor: Some((10, 30)),
        })
        .unwrap();
        // charge = 50 * 1.5 = 75; minimum applied = 900*10/30 = 300.
        assert_eq!(out.total_poisha, 30_000);
        assert_eq!(out.lines.len(), 2);
        assert_eq!(
            out.lines[0].description,
            "Orders: 150 × ৳1.5 (100 included)"
        );
        assert_eq!(
            out.lines[1].description,
            "Minimum monthly billing adjustment"
        );
        assert_eq!(out.trace["minimumApplied"], json!(300));
        assert_eq!(out.trace["billableUnits"], json!(50));
    }

    #[test]
    fn engine_missing_usage_and_unknown_meter_fail_closed() {
        let doc = close_out_doc();
        let err = engine_compute(&EngineInput {
            pricing: &doc,
            sources: &Sources::default(),
            add_ons: &[],
            usage: &[],
            held_limits: None,
            period_start_ms: 0,
            period_end_ms: DAY_MS,
            plan_name: "Growth",
            interval_label: "metered usage",
            period_label: "x".into(),
            minimum_factor: None,
        })
        .unwrap_err();
        assert_eq!(err.0.status, 500);
        assert!(err.0.message.to_string().contains("No usage reading"));

        let doc = parse_pricing_document(&json!({
            "metering": {"metric": "bogus", "ratePerUnit": 1}
        }));
        let usage = vec![("bogus".to_string(), dec("5"))];
        let err = engine_compute(&EngineInput {
            pricing: &doc,
            sources: &Sources::default(),
            add_ons: &[],
            usage: &usage,
            held_limits: None,
            period_start_ms: 0,
            period_end_ms: DAY_MS,
            plan_name: "Growth",
            interval_label: "metered usage",
            period_label: "x".into(),
            minimum_factor: None,
        })
        .unwrap_err();
        assert!(err.0.message.to_string().contains("Unknown meter key"));
    }

    #[test]
    fn engine_addon_feature_override_bills_despite_zero_base() {
        // Node close-out quirk: add-on baseFee forced 0, but a
        // package featurePrices override still charges.
        let doc = parse_pricing_document(&json!({
            "baseFee": {"amount": 0, "currency": "BDT"},
            "featurePrices": [
                {"featureKey": "pos", "amount": 300, "period": "MONTHLY"}
            ]
        }));
        let add_ons = vec![ResolvedAddOn {
            name: "POS".into(),
            base_fee: Decimal::ZERO,
            catalog_fee: dec("500"),
            price_overridden: false,
            metering: None,
            features: vec!["pos".into()],
            period: Some("MONTHLY".into()),
            period_days: None,
            included_in_package: false,
        }];
        let out = engine_compute(&EngineInput {
            pricing: &doc,
            sources: &Sources::default(),
            add_ons: &add_ons,
            usage: &[],
            held_limits: None,
            period_start_ms: 0,
            period_end_ms: 15 * DAY_MS,
            plan_name: "Growth",
            interval_label: "metered usage",
            period_label: "a to b".into(),
            minimum_factor: Some((15, 30)),
        })
        .unwrap();
        // 300 monthly over a 15-day partial period: 300*15/30.4375.
        assert_eq!(out.total_poisha, poisha_of(dec("147.84")));
        assert_eq!(out.trace["addOns"][0]["priceSource"], json!("package"));
        assert_eq!(out.trace["addOns"][0]["catalogFee"], json!(500));
    }

    #[test]
    fn engine_priced_limit_missing_held_fails_closed() {
        let doc = parse_pricing_document(&json!({
            "pricedLimits": [
                {"limitKey": "staff_users", "included": 5, "unitPrice": 120}
            ]
        }));
        let err = engine_compute(&EngineInput {
            pricing: &doc,
            sources: &Sources::default(),
            add_ons: &[],
            usage: &[],
            held_limits: None,
            period_start_ms: 0,
            period_end_ms: DAY_MS,
            plan_name: "Growth",
            interval_label: "metered usage",
            period_label: "x".into(),
            minimum_factor: None,
        })
        .unwrap_err();
        assert!(err.0.message.to_string().contains("No held reading"));
        let held = vec![("staff_users".to_string(), dec("8"))];
        let out = engine_compute(&EngineInput {
            pricing: &doc,
            sources: &Sources::default(),
            add_ons: &[],
            usage: &[],
            held_limits: Some(&held),
            period_start_ms: 0,
            period_end_ms: DAY_MS,
            plan_name: "Growth",
            interval_label: "metered usage",
            period_label: "x".into(),
            minimum_factor: None,
        })
        .unwrap();
        assert_eq!(out.total_poisha, 36_000);
        assert_eq!(out.lines[0].description, "Extra staff seat: (8−5) × ৳120");
    }

    #[test]
    fn parse_usage_payloads() {
        let payload = json!({
            "limits": [
                {"key": "products", "used": 12.9},
                {"key": "bogus", "used": 5},
                {"key": "products", "used": 20},
                {"key": "staff_users", "used": "3"}
            ],
            "meters": [
                {"key": "orders_per_month", "used": 44.5},
                {"key": "storage_gb_months", "used": 2.75},
                {"key": "emails_sent", "used": 999}
            ],
            "ordersBreakdown": {"storefront": 10.7, "imported": 2, "other": -1}
        });
        let period = parse_period_usage(&payload, 7).unwrap();
        assert_eq!(usage_lookup(&period, "products"), Some(dec("20")));
        assert_eq!(usage_lookup(&period, "orders_per_month"), Some(dec("44.5")));
        assert_eq!(usage_lookup(&period, "emails_sent"), Some(dec("7")));
        let (limits, extra) = parse_refresh_entries(&payload).unwrap();
        assert_eq!(limits.len(), 1);
        assert_eq!(usage_lookup(&extra, "storage_gb_months"), Some(dec("2.75")));
        assert_eq!(usage_lookup(&extra, "orders_storefront"), Some(dec("10")));
        assert_eq!(usage_lookup(&extra, "orders_other"), None);
        assert_eq!(usage_lookup(&extra, "emails_sent"), None);
        assert!(parse_refresh_entries(&json!({"limits": []})).is_err());
    }

    #[test]
    fn check_locked_rules() {
        let prepared = Prepared {
            now_ms: 0,
            required: true,
            close_out: None,
            snapshot: Some(Snapshot {
                subscription_id: "s1".into(),
                plan_version_id: "pv1".into(),
                period_start_ms: 10,
                period_end_ms: 20,
            }),
            tax_rate_text: "0".into(),
            tax_inclusive: false,
        };
        assert!(!check_locked(Some(&prepared), false, None).unwrap());
        assert!(!check_locked(Some(&prepared), true, Some(("s1", "pv1", 10, 20))).unwrap());
        assert!(check_locked(Some(&prepared), true, Some(("s1", "pv2", 10, 20))).is_err());
        assert!(check_locked(None, true, Some(("s1", "pv1", 10, 20))).is_err());
    }
}
