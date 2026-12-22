//! Pure metric contract. Node: `metric-contract.ts`,
//! `settlement-source.ts`, `common/finance/return-impact.ts`,
//! `common/finance/order-due.ts`, filter-service segment helpers.
//! Money exact Decimal; allocateDiscount in integer poisha.
use ecomate_domain::analytics::parse_iso_instant_ms;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::Value;

pub fn recognition_group(status: &str) -> Option<&'static str> {
    Some(match status {
        "Pending" | "Payment Pending" | "Payment Verifying" | "Hold" | "Recall" | "No Response" => {
            "pre_fulfilment"
        }
        "Confirmed" | "Packed" | "Packing Hold" | "Shipping" => "in_fulfilment",
        "Delivered" => "recognised",
        "Partial" => "unrecognised_flagged",
        "Return Pending" | "Returned" | "Damaged" => "conditional",
        "Cancelled" => "never",
        _ => return None,
    })
}

/// Timeline entries (status, epoch ms if parseable).
pub fn timeline_entries(timeline: &Value) -> Vec<(String, Option<i64>)> {
    let Some(arr) = timeline.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|e| {
            let status = e.get("status")?.as_str()?.to_string();
            let at = e
                .get("timestamp")
                .and_then(|t| t.as_str())
                .and_then(parse_iso_instant_ms);
            Some((status, at))
        })
        .collect()
}

fn latest_transition(entries: &[(String, Option<i64>)], statuses: &[&str]) -> Option<i64> {
    let mut best: Option<i64> = None;
    for (status, at) in entries {
        if !statuses.contains(&status.as_str()) {
            continue;
        }
        if let Some(t) = at
            && best.is_none_or(|b| *t >= b)
        {
            best = Some(*t);
        }
    }
    best
}

pub struct RevenueEvent {
    pub recognised: bool,
    pub revenue_date_ms: Option<i64>,
    pub source: Option<&'static str>,
    pub undated_delivery: bool,
}

/// Node `resolveRevenueEvent`.
pub fn resolve_revenue_event(
    timeline: &Value,
    dispatch_delivered_at_ms: Option<i64>,
    current_status: &str,
) -> RevenueEvent {
    let entries = timeline_entries(timeline);
    if let Some(at) = latest_transition(&entries, &["Delivered"]) {
        return RevenueEvent {
            recognised: true,
            revenue_date_ms: Some(at),
            source: Some("timeline"),
            undated_delivery: false,
        };
    }
    if let Some(at) = dispatch_delivered_at_ms {
        return RevenueEvent {
            recognised: true,
            revenue_date_ms: Some(at),
            source: Some("dispatch"),
            undated_delivery: false,
        };
    }
    let claims = ["Delivered", "Returned", "Damaged"].contains(&current_status)
        || entries
            .iter()
            .any(|(s, _)| ["Delivered", "Returned", "Damaged"].contains(&s.as_str()));
    RevenueEvent {
        recognised: false,
        revenue_date_ms: None,
        source: None,
        undated_delivery: claims,
    }
}

pub struct ReturnResolution {
    pub has_return: bool,
    pub return_at_ms: Option<i64>,
    pub reverses_revenue: bool,
}

/// Node `resolveReturn`.
pub fn resolve_return(timeline: &Value, delivered_at_ms: Option<i64>) -> ReturnResolution {
    let entries = timeline_entries(timeline);
    match latest_transition(&entries, &["Returned", "Damaged"]) {
        None => ReturnResolution {
            has_return: entries
                .iter()
                .any(|(s, _)| s == "Returned" || s == "Damaged"),
            return_at_ms: None,
            reverses_revenue: false,
        },
        Some(at) => ReturnResolution {
            has_return: true,
            return_at_ms: Some(at),
            reverses_revenue: delivered_at_ms.is_some_and(|d| at >= d),
        },
    }
}

/// Node `resolvePartialRecognition`: latest Partial entry (by position).
pub fn resolve_partial(status: &str, timeline: &Value) -> (bool, Option<i64>) {
    if status != "Partial" {
        return (false, None);
    }
    let entries = timeline_entries(timeline);
    for (s, at) in entries.iter().rev() {
        if s == "Partial" {
            return (at.is_some(), *at);
        }
    }
    (false, None)
}

/// Node `allocateDiscount`: proportional, poisha-exact,
/// largest-remainder leftover. Returns (allocated, net) per line.
pub fn allocate_discount(grosses: &[Decimal], discount: Decimal) -> Vec<(Decimal, Decimal)> {
    let cents = |d: Decimal| -> i64 {
        (d * Decimal::from(100))
            .round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
            .try_into()
            .unwrap_or(0)
    };
    let gross_cents: Vec<i64> = grosses
        .iter()
        .map(|g| if *g > Decimal::ZERO { cents(*g) } else { 0 })
        .collect();
    let gross_sum: i64 = gross_cents.iter().sum();
    let from_cents = |c: i64| Decimal::from(c) / Decimal::from(100);
    if gross_sum <= 0 || discount <= Decimal::ZERO {
        return gross_cents
            .iter()
            .map(|c| (Decimal::ZERO, from_cents(*c)))
            .collect();
    }
    let discount_cents = cents(discount);
    if discount_cents >= gross_sum {
        return gross_cents
            .iter()
            .map(|c| (from_cents(*c), Decimal::ZERO))
            .collect();
    }
    // raw = gross*discount/gross_sum as exact rational; floor + frac.
    let mut floors: Vec<i64> = Vec::new();
    let mut fracs: Vec<(usize, i128)> = Vec::new(); // remainder numerator
    for (i, c) in gross_cents.iter().enumerate() {
        let num = i128::from(*c) * i128::from(discount_cents);
        let den = i128::from(gross_sum);
        floors.push((num / den) as i64);
        fracs.push((i, num % den));
    }
    let mut order = fracs.clone();
    order.sort_by_key(|a| std::cmp::Reverse(a.1));
    let mut leftover = discount_cents - floors.iter().sum::<i64>();
    let mut bonus = vec![0i64; gross_cents.len()];
    let mut k = 0usize;
    while leftover > 0 && k < order.len() * 2 {
        let i = order[k % order.len()].0;
        if floors[i] + bonus[i] < gross_cents[i] {
            bonus[i] += 1;
            leftover -= 1;
        }
        k += 1;
    }
    gross_cents
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let allocated = (floors[i] + bonus[i]).min(*c);
            (from_cents(allocated), from_cents(c - allocated))
        })
        .collect()
}

pub fn cogs_line_state(cost_snapshot: Option<Decimal>, cost_type: Option<&str>) -> &'static str {
    if cost_snapshot.is_none() {
        return "unavailable";
    }
    match cost_type {
        Some("actual") => "actual",
        Some("estimated") => "estimated",
        _ => "unavailable",
    }
}

pub fn fulfillment_cost_state(
    shipping_cost: Option<Decimal>,
    source: Option<&str>,
) -> &'static str {
    if shipping_cost.is_none() {
        return "unavailable";
    }
    match source {
        Some("manual") | Some("courier_invoice") => "actual",
        Some("courier_default") => "estimated",
        _ => "unavailable",
    }
}

pub struct MarketingPeriodCost {
    pub total: Decimal,
    pub dated_amount: Decimal,
    pub undated_amount: Decimal,
    pub dated_rows: i64,
    pub undated_rows: i64,
    pub state: &'static str,
}

/// Node `marketingPeriodCost` over (cost, spend_date_ms) rows.
/// Undated aggregate rows are expanded by the caller as count rows.
pub fn marketing_period_cost(
    rows: &[(Decimal, Option<i64>)],
    start_ms: i64,
    end_ms: i64,
) -> MarketingPeriodCost {
    let (mut dated_amount, mut undated_amount) = (Decimal::ZERO, Decimal::ZERO);
    let (mut dated_rows, mut undated_rows) = (0i64, 0i64);
    for (cost, at) in rows {
        match at {
            None => {
                undated_rows += 1;
                undated_amount += *cost;
            }
            Some(at) if *at >= start_ms && *at <= end_ms => {
                dated_rows += 1;
                dated_amount += *cost;
            }
            Some(_) => {}
        }
    }
    MarketingPeriodCost {
        total: dated_amount,
        dated_amount,
        undated_amount,
        dated_rows,
        undated_rows,
        state: if undated_rows > 0 {
            "unavailable"
        } else {
            "actual"
        },
    }
}

/// Node `collectionKindOf`.
pub fn collection_kind(payment_option_type: Option<&str>) -> &'static str {
    match payment_option_type {
        Some("CASH_ON_DELIVERY") => "cod",
        Some("FULL_PAYMENT") | Some("PARTIAL_PAYMENT") => "online",
        _ => "unknown",
    }
}

/// Node `inferDeliveryChargeRetained` (online only path used).
/// Returns (retained, inference).
pub fn infer_dcr(shipping_charge: Decimal, refund_amount: Decimal) -> (Decimal, &'static str) {
    if refund_amount <= Decimal::ZERO {
        (shipping_charge, "none")
    } else if refund_amount >= shipping_charge {
        (Decimal::ZERO, "covered")
    } else {
        (shipping_charge, "below")
    }
}

pub fn round2(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Node `normalizePhone` (BD mobile).
pub fn normalize_phone(input: &str) -> Option<String> {
    let cleaned: String = input
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '+')
        .collect();
    let digits = if cleaned.starts_with("+8801") && cleaned.len() == 14 {
        cleaned[1..].to_string()
    } else if cleaned.starts_with("8801") && cleaned.len() == 13 {
        cleaned.clone()
    } else if cleaned.starts_with("01") && cleaned.len() == 11 {
        format!("880{}", &cleaned[1..])
    } else if cleaned.starts_with('1')
        && cleaned.len() == 10
        && cleaned[1..2].chars().all(|c| ('3'..='9').contains(&c))
    {
        format!("880{cleaned}")
    } else {
        return None;
    };
    if digits.len() != 13 || !digits.starts_with("8801") {
        return None;
    }
    Some(format!("+{digits}"))
}

/// Node `customerKeyOf`.
pub fn customer_key(
    customer_id: Option<&str>,
    customer_phone: Option<&str>,
    guest_phone: Option<&str>,
) -> String {
    if let Some(id) = customer_id {
        return format!("customer:{id}");
    }
    let phone = normalize_phone(customer_phone.or(guest_phone).unwrap_or(""));
    match phone {
        Some(p) => format!("phone:{p}"),
        None => "unattributed".into(),
    }
}

pub const VIP_MIN_LIFETIME: i64 = 5;
pub const VIP_POLICY_RATIONALE: &str = "Default loyalty policy: VIP means returning (recognised revenue before the range) plus at least 5 lifetime recognised orders. Not a universal truth — the UI labels the policy.";

/// Segment from lifetime history map key -> (first_ms, lifetime).
pub fn segment_of(
    key: &str,
    range_start_ms: i64,
    history: &std::collections::HashMap<String, (i64, i64)>,
) -> &'static str {
    match history.get(key) {
        None => "new",
        Some((first, _)) if *first >= range_start_ms => "new",
        Some((_, lifetime)) if *lifetime >= VIP_MIN_LIFETIME => "vip",
        Some(_) => "returning",
    }
}

pub fn derive_history(events: &[(String, i64)]) -> std::collections::HashMap<String, (i64, i64)> {
    let mut map: std::collections::HashMap<String, (i64, i64)> = Default::default();
    for (key, at) in events {
        let entry = map.entry(key.clone()).or_insert((*at, 0));
        entry.1 += 1;
        if *at < entry.0 {
            entry.0 = *at;
        }
    }
    map
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn allocate_exact_poisha() {
        let out = allocate_discount(
            &[Decimal::from(100), Decimal::from(100), Decimal::from(100)],
            Decimal::from(10),
        );
        let total: Decimal = out.iter().map(|(a, _)| *a).sum();
        assert_eq!(total, Decimal::from(10));
        // largest remainder: 3.34/3.33/3.33 (first wins tie in Node sort? stable)
        assert_eq!(out[0].0 + out[0].1, Decimal::from(100));
    }
    #[test]
    fn revenue_event_timeline_wins() {
        let tl = json!([{"status":"Delivered","timestamp":"2026-01-02T00:00:00.000Z"}]);
        let ev = resolve_revenue_event(&tl, Some(0), "Delivered");
        assert!(ev.recognised);
        assert_eq!(ev.source, Some("timeline"));
        let ev2 = resolve_revenue_event(&json!([]), None, "Delivered");
        assert!(ev2.undated_delivery);
    }
    #[test]
    fn phone_normalize() {
        assert_eq!(
            normalize_phone("01712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(normalize_phone("123"), None);
    }
}
