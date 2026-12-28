//! Registry computation slices (wave 5 lane A): exact Node ports of
//! pricing/blocking.ts, pricing-document parse slice,
//! pricing-engine resolveEffectivePricing (registry output slice),
//! usage.limits merge, billing-mode registryBillingState.
//! Node evidence: main 69d487c. Money stays JS-number shaped here
//! because the registry payload itself carries numbers (display /
//! quota), never poisha strings; arithmetic mirrors Node f64 +
//! round2 exactly instead of inventing a different rounding.

use serde_json::{Map, Value, json};

/// Known blocking areas (pricing-document BLOCKING_AREAS).
pub const BLOCKING_AREAS: [&str; 5] = [
    "orders",
    "pos",
    "storefront_checkout",
    "products",
    "admin_writes",
];

/// Limit keys (shared-types LIMIT_KEYS).
pub const LIMIT_KEYS: [&str; 18] = [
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

/// Default POS grace orders (settings DEFAULT_POS_GRACE_ORDERS).
pub const DEFAULT_POS_GRACE_ORDERS: f64 = 10.0;

fn is_plain_object(v: &Value) -> bool {
    v.is_object()
}

fn non_negative_number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}

/// JS Number(value) for JSON values (settings asNumber / overrides).
pub fn js_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Null => 0.0,
        _ => f64::NAN,
    }
}

/// JS Math.round: half toward +infinity.
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// trusted-postpaid round2: Math.round((v + EPSILON) * 100) / 100.
pub fn round2(v: f64) -> f64 {
    js_round((v + f64::EPSILON) * 100.0) / 100.0
}

/// JSON number for an f64, Node-shaped (integers stay integers).
pub fn num(v: f64) -> Value {
    if v.is_finite() && v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
        json!(v as i64)
    } else {
        serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number)
    }
}

/// sanitizeBlockedAreas: known + not forbidden (R-4), input order
/// and duplicates preserved exactly like Node filter.
pub fn sanitize_blocked_areas(areas: &[String]) -> Vec<String> {
    areas
        .iter()
        .filter(|a| {
            BLOCKING_AREAS.contains(&a.as_str())
                && a.as_str() != "orders"
                && a.as_str() != "storefront_checkout"
        })
        .cloned()
        .collect()
}

/// Parsed blocking slice of a pricing document.
#[derive(Debug, Clone, PartialEq)]
pub struct BlockingSlice {
    /// grace_then_block | block_immediately.
    pub mode: String,
    /// Sanitised areas.
    pub blocked_areas: Vec<String>,
    /// Plan POS grace override, when valid.
    pub pos_grace_orders: Option<i64>,
}

/// Parsed metering slice.
#[derive(Debug, Clone, PartialEq)]
pub struct MeteringSlice {
    /// Included units per period.
    pub included: i64,
    /// Rate per unit above included.
    pub rate_per_unit: f64,
    /// Monthly floor, null = none.
    pub minimum_monthly: Option<f64>,
}

/// Registry-relevant slice of parsePricingDocument.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PricingSlice {
    /// (amount, currency) when baseFee object present.
    pub base_fee: Option<(f64, String)>,
    /// Metering when present.
    pub metering: Option<MeteringSlice>,
    /// Blocking when present.
    pub blocking: Option<BlockingSlice>,
}

fn int_at_least_zero(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    if n.is_finite() && n.fract() == 0.0 && n >= 0.0 {
        Some(n as i64)
    } else {
        None
    }
}

/// parsePricingDocument, registry slice only (baseFee/metering/
/// blocking). Lenient, never throws, Node defaults exact.
pub fn parse_pricing_slice(value: &Value) -> PricingSlice {
    let mut doc = PricingSlice::default();
    if !is_plain_object(value) {
        return doc;
    }
    if is_plain_object(&value["baseFee"]) {
        let amount = non_negative_number(&value["baseFee"]["amount"]).unwrap_or(0.0);
        let currency = value["baseFee"]["currency"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("BDT")
            .to_string();
        doc.base_fee = Some((amount, currency));
    }
    if is_plain_object(&value["metering"]) {
        let m = &value["metering"];
        doc.metering = Some(MeteringSlice {
            included: int_at_least_zero(&m["included"]).unwrap_or(0),
            rate_per_unit: non_negative_number(&m["ratePerUnit"]).unwrap_or(0.0),
            minimum_monthly: if m["minimumMonthly"].is_null() {
                None
            } else {
                non_negative_number(&m["minimumMonthly"])
            },
        });
    }
    if is_plain_object(&value["blocking"]) {
        let b = &value["blocking"];
        let mode = match b["mode"].as_str() {
            Some(m @ ("grace_then_block" | "block_immediately")) => m.to_string(),
            _ => "grace_then_block".to_string(),
        };
        let areas: Vec<String> = b["blockedAreas"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        doc.blocking = Some(BlockingSlice {
            mode,
            blocked_areas: sanitize_blocked_areas(&areas),
            pos_grace_orders: int_at_least_zero(&b["posGraceOrders"]),
        });
    }
    doc
}

/// resolveBlockingConfig: override > plan > default. An override
/// drops posGraceOrders (Node shape); plan keeps it.
pub fn resolve_blocking_config(
    plan: Option<&BlockingSlice>,
    override_row: Option<(&str, &[String])>,
) -> BlockingSlice {
    if let Some((mode, areas)) = override_row {
        return BlockingSlice {
            mode: if mode == "block_immediately" {
                "block_immediately".into()
            } else {
                "grace_then_block".into()
            },
            blocked_areas: sanitize_blocked_areas(areas),
            pos_grace_orders: None,
        };
    }
    if let Some(plan) = plan {
        return BlockingSlice {
            mode: plan.mode.clone(),
            blocked_areas: sanitize_blocked_areas(&plan.blocked_areas),
            pos_grace_orders: plan.pos_grace_orders,
        };
    }
    BlockingSlice {
        mode: "grace_then_block".into(),
        blocked_areas: Vec::new(),
        pos_grace_orders: None,
    }
}

/// resolveBlockedAreas: PAST_DUE only; block_immediately at once;
/// grace_then_block after graceEndsAt (missing/invalid = blocked).
/// `grace_ends_at_ms`/`now_ms` are epoch millis.
pub fn resolve_blocked_areas(
    subscription_status: Option<&str>,
    tenant_status: Option<&str>,
    grace_ends_at_ms: Option<i64>,
    config: &BlockingSlice,
    now_ms: i64,
) -> Vec<String> {
    let past_due = [subscription_status, tenant_status]
        .iter()
        .any(|s| s.is_some_and(|v| v.eq_ignore_ascii_case("PAST_DUE")));
    if !past_due {
        return Vec::new();
    }
    let areas = sanitize_blocked_areas(&config.blocked_areas);
    if areas.is_empty() || config.mode == "block_immediately" {
        return areas;
    }
    match grace_ends_at_ms {
        Some(end) if now_ms <= end => Vec::new(),
        _ => areas,
    }
}

/// coerceLimit: finite non-negative number floored, else unlimited.
pub fn coerce_limit(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    if n.is_finite() && n >= 0.0 {
        Some(n.floor() as i64)
    } else {
        None
    }
}

/// mergePlanLimitsWithOverrides: overrides win (known keys only,
/// null-coerced skipped); unknown plan keys preserved.
pub fn merge_plan_limits(plan_limits: &Value, overrides: &[(String, Value)]) -> Value {
    let mut merged: Map<String, Value> = plan_limits.as_object().cloned().unwrap_or_default();
    for (key, value) in overrides {
        if !LIMIT_KEYS.contains(&key.as_str()) {
            continue;
        }
        if let Some(v) = coerce_limit(value) {
            merged.insert(key.clone(), json!(v));
        }
    }
    Value::Object(merged)
}

/// mergeAddOnLimits: grants only RAISE a finite cap, scaled by
/// quantity; absent key = unlimited, never capped by a grant.
pub fn merge_addon_limits(base: Value, addons: &[(Value, Option<f64>)]) -> Value {
    let mut merged: Map<String, Value> = base.as_object().cloned().unwrap_or_default();
    for (limits, quantity) in addons {
        let Some(obj) = limits.as_object() else {
            continue;
        };
        let raw_q = quantity.unwrap_or(1.0);
        let q = if raw_q == 0.0 || !raw_q.is_finite() {
            1.0
        } else {
            raw_q
        };
        let quantity = (q.floor() as i64).max(1);
        for (key, value) in obj {
            if !LIMIT_KEYS.contains(&key.as_str()) {
                continue;
            }
            let Some(grant) = coerce_limit(value).map(|g| g * quantity) else {
                continue;
            };
            if let Some(current) = merged.get(key).and_then(coerce_limit)
                && grant > current
            {
                merged.insert(key.clone(), json!(grant));
            }
        }
    }
    Value::Object(merged)
}

/// Effective pricing registry output slice.
/// `version` = (price_text, currency, pricing_json) when a plan
/// version exists; overrides ordered key ASC, id ASC (SQL order);
/// rate-tier purchases oldest first.
pub fn effective_pricing(
    version: Option<(&str, Option<&str>, &Value)>,
    overrides: &[(String, String)],
    rate_tier_purchases: &[f64],
) -> Value {
    let mut doc = match version {
        Some((price, currency, pricing)) => {
            let mut doc = parse_pricing_slice(pricing);
            if doc.base_fee.is_none() {
                let amount = price.parse::<f64>().unwrap_or(0.0);
                doc.base_fee = Some((
                    if amount.is_finite() && amount >= 0.0 {
                        amount
                    } else {
                        0.0
                    },
                    currency
                        .filter(|s| !s.is_empty())
                        .unwrap_or("BDT")
                        .to_string(),
                ));
            }
            doc
        }
        None => PricingSlice::default(),
    };
    if let Some(metering) = &mut doc.metering {
        for rate in rate_tier_purchases {
            metering.rate_per_unit = *rate;
        }
    }
    for (key, raw) in overrides {
        let value = raw.trim().parse::<f64>().unwrap_or(f64::NAN);
        if !value.is_finite() || value < 0.0 {
            continue;
        }
        match key.as_str() {
            "base_fee" => {
                let currency = doc
                    .base_fee
                    .as_ref()
                    .map(|(_, c)| c.clone())
                    .unwrap_or_else(|| "BDT".into());
                doc.base_fee = Some((value, currency));
            }
            "per_order_rate" => {
                if let Some(m) = &mut doc.metering {
                    m.rate_per_unit = value;
                }
            }
            "minimum_monthly" => {
                if let Some(m) = &mut doc.metering {
                    m.minimum_monthly = Some(value);
                }
            }
            // feature:<key> overrides never reach registry output.
            _ => {}
        }
    }
    json!({
        "baseFee": doc.base_fee.as_ref().map(|(a, _)| num(*a)),
        "ratePerUnit": doc.metering.as_ref().map(|m| num(m.rate_per_unit)),
        "minimumMonthly": doc.metering.as_ref()
            .and_then(|m| m.minimum_monthly).map(num),
        "currency": doc.base_fee.as_ref()
            .map(|(_, c)| c.clone()).unwrap_or_else(|| "BDT".into()),
    })
}

/// JS truthiness for JSON values.
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// One PostpaidGrant row (registry slice).
#[derive(Debug, Clone)]
pub struct GrantRow {
    /// Metric key or '*'.
    pub metric: String,
    /// Revoked?
    pub revoked: bool,
    /// depositHeldAmount decimal text.
    pub deposit_held: String,
    /// peakMonthlyAmount decimal text.
    pub peak_monthly: String,
    /// Grant reason.
    pub reason: Option<String>,
    /// createdAt ISO.
    pub granted_at: Option<String>,
}

/// registryBillingState per tenant: postpaid flag + trusted status
/// (published only when enabled or deposit held, else null; the
/// caller applies the system-tenant null rule).
pub fn billing_state(grants: &[GrantRow], open_invoice_metadata: &[Value]) -> (bool, Value) {
    let postpaid = grants
        .iter()
        .any(|g| !g.revoked && (g.metric == "orders_per_month" || g.metric == "*"));
    let star = grants.iter().find(|g| g.metric == "*");
    let Some(star) = star else {
        return (postpaid, Value::Null);
    };
    let peak = round2(star.peak_monthly.parse::<f64>().unwrap_or(0.0));
    let deposit_held = round2(star.deposit_held.parse::<f64>().unwrap_or(0.0));
    let enabled = !star.revoked;
    if !enabled && deposit_held <= 0.0 {
        return (postpaid, Value::Null);
    }
    let unpaid: f64 = open_invoice_metadata
        .iter()
        .filter(|meta| !js_truthy(&meta["trustedDepositAppliedAt"]))
        .map(|meta| {
            let amount = js_number(&meta["trustedDepositAmount"]);
            if amount.is_nan() {
                0.0
            } else {
                amount.max(0.0)
            }
        })
        .sum();
    (
        postpaid,
        json!({
            "enabled": enabled,
            "depositHeld": num(deposit_held),
            "peakMonthly": num(peak),
            "requiredDeposit": num(peak),
            "unpaidDepositDue": num(round2(unpaid)),
            "currency": "BDT",
            "reason": star.reason,
            "grantedAt": star.granted_at,
        }),
    )
}

/// quotaState registry shape.
pub fn quota_state(
    is_system: bool,
    metering: Option<&MeteringSlice>,
    period_start: Option<&str>,
    period_end: Option<&str>,
    plan_pos_grace: Option<i64>,
    settings_pos_grace: f64,
    postpaid: bool,
) -> Value {
    if is_system {
        return json!({
            "included": Value::Null,
            "periodStart": Value::Null,
            "periodEnd": Value::Null,
            "posGraceOrders": num(settings_pos_grace),
            "postpaid": true,
        });
    }
    json!({
        "included": metering.map(|m| m.included),
        "periodStart": period_start,
        "periodEnd": period_end,
        "posGraceOrders": plan_pos_grace
            .map(|v| json!(v))
            .unwrap_or_else(|| num(settings_pos_grace)),
        "postpaid": postpaid,
    })
}

/// Settings posGraceOrders from stored billing_settings value
/// (asNumber semantics; non-record = default).
pub fn settings_pos_grace(stored: &Value) -> f64 {
    let Some(obj) = stored.as_object() else {
        return DEFAULT_POS_GRACE_ORDERS;
    };
    // Absent key = undefined -> NaN -> fallback; explicit null = 0.
    let Some(raw) = obj.get("posGraceOrders") else {
        return DEFAULT_POS_GRACE_ORDERS;
    };
    let n = js_number(raw);
    if n.is_finite() {
        n
    } else {
        DEFAULT_POS_GRACE_ORDERS
    }
}

#[cfg(test)]
#[path = "registry_tests.rs"]
mod tests;
