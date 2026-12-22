//! Received-return impact. Node: `common/finance/return-impact.ts`
//! walk/parseReturnDamage/computeReceivedReturnImpact/
//! receivedReturnQuantities/receivedReturnValue. Exact Decimal.
use ecomate_domain::analytics::parse_iso_instant_ms;
use rust_decimal::Decimal;
use serde_json::Value;

pub const RECEIVED_RETURN_STATUSES: [&str; 3] = ["RECEIVED", "RESTOCKED", "CLOSED"];

#[derive(Clone)]
pub struct ReceivedReturn {
    pub status: String,
    pub received_at_ms: Option<i64>,
    pub items: Value,
}

pub struct ReturnMatchItem {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub price: Decimal,
    pub quantity: i64,
    pub cost_snapshot: Option<Decimal>,
    pub addon_amount: Decimal,
    pub addon_cost_amount: Decimal,
}

#[derive(Default)]
pub struct ReceivedReturnImpact {
    pub events: i64,
    pub undated_events: i64,
    pub units: i64,
    pub value: Decimal,
    pub cogs_reversal: Decimal,
    pub cogs_unavailable_units: i64,
    pub receive_damaged_units: i64,
    pub receive_damage_cost: Decimal,
    pub receive_damage_unavailable_units: i64,
    pub later_damage_units: i64,
    pub later_damage_expense: Decimal,
    pub later_damage_unavailable_units: i64,
    pub later_damage_events: i64,
}

struct ParsedDamage {
    receive_damaged: i64,
    later_events: Vec<(i64, Option<i64>)>,
}

fn num(v: Option<&Value>) -> f64 {
    v.and_then(|x| x.as_f64()).unwrap_or(0.0)
}

fn parse_damage(quantity: i64, damaged_quantity: f64, damage_log: &Value) -> ParsedDamage {
    let line_quantity = quantity.max(0);
    let damaged_total = ((damaged_quantity.floor() as i64).max(0)).min(line_quantity);
    let log: Vec<&Value> = damage_log
        .as_array()
        .map(|a| a.iter().filter(|e| e.is_object()).collect())
        .unwrap_or_default();
    let logged: Vec<(i64, Option<i64>, bool)> = log
        .iter()
        .map(|e| {
            (
                (num(e.get("qty")).floor() as i64).max(0),
                e.get("at")
                    .and_then(|a| a.as_str())
                    .and_then(parse_iso_instant_ms),
                e.get("phase").and_then(|p| p.as_str()) == Some("later"),
            )
        })
        .filter(|(qty, _, _)| *qty > 0)
        .collect();
    if logged.is_empty() {
        return ParsedDamage {
            receive_damaged: damaged_total,
            later_events: Vec::new(),
        };
    }
    let logged_receive: i64 = logged
        .iter()
        .filter(|(_, _, l)| !l)
        .map(|(q, _, _)| q)
        .sum();
    let logged_later: Vec<&(i64, Option<i64>, bool)> =
        logged.iter().filter(|(_, _, l)| *l).collect();
    let logged_later_qty: i64 = logged_later.iter().map(|(q, _, _)| q).sum();
    let unlogged = (damaged_total - logged_receive - logged_later_qty).max(0);
    let receive_damaged = (logged_receive + unlogged).min(line_quantity);
    let later_capacity = (line_quantity - receive_damaged).max(0);
    let mut later_left = (damaged_total - receive_damaged).min(later_capacity);
    let mut later_events = Vec::new();
    for (qty, at, _) in logged_later {
        if later_left <= 0 {
            break;
        }
        let take = (*qty).min(later_left);
        later_left -= take;
        later_events.push((take, *at));
    }
    ParsedDamage {
        receive_damaged,
        later_events,
    }
}

struct ReturnLine {
    product_id: String,
    variant_id: Option<String>,
    quantity: i64,
    damaged_quantity: f64,
    damage_log: Value,
}

fn parse_lines(items: &Value) -> Vec<ReturnLine> {
    let Some(arr) = items.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter(|it| it.is_object())
        .filter_map(|it| {
            let product_id = it.get("productId")?.as_str()?.to_string();
            let quantity = num(it.get("quantity"));
            if !quantity.is_finite() || quantity <= 0.0 {
                return None;
            }
            Some(ReturnLine {
                product_id,
                variant_id: it
                    .get("variantId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                quantity: quantity as i64,
                damaged_quantity: num(it.get("damagedQuantity")),
                damage_log: it
                    .get("damageLog")
                    .filter(|d| d.is_array())
                    .cloned()
                    .unwrap_or(Value::Array(Vec::new())),
            })
        })
        .collect()
}

fn match_line(line: &ReturnLine, items: &[ReturnMatchItem]) -> Option<usize> {
    let candidates: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, i)| i.product_id.as_deref() == Some(line.product_id.as_str()))
        .map(|(idx, _)| idx)
        .collect();
    if candidates.is_empty() {
        return None;
    }
    if let Some(variant) = &line.variant_id {
        return candidates
            .into_iter()
            .find(|idx| items[*idx].variant_id.as_deref() == Some(variant.as_str()));
    }
    if let Some(simple) = candidates
        .iter()
        .find(|idx| items[**idx].variant_id.is_none())
    {
        return Some(*simple);
    }
    if candidates.len() == 1 {
        Some(candidates[0])
    } else {
        None
    }
}

fn walk(
    returns: &[ReceivedReturn],
    items: &[ReturnMatchItem],
    range: Option<(i64, i64)>,
) -> (ReceivedReturnImpact, Vec<i64>) {
    let mut remaining: Vec<i64> = items.iter().map(|i| i.quantity.max(0)).collect();
    let mut by_line = vec![0i64; items.len()];
    let mut ordered: Vec<&ReceivedReturn> = returns
        .iter()
        .filter(|r| RECEIVED_RETURN_STATUSES.contains(&r.status.as_str()))
        .collect();
    // Undated first, then by receivedAt (stable).
    ordered.sort_by(|a, b| match (a.received_at_ms, b.received_at_ms) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (Some(_), None) => std::cmp::Ordering::Greater,
        (Some(x), Some(y)) => x.cmp(&y),
    });
    let mut impact = ReceivedReturnImpact::default();
    for r in ordered {
        let at = r.received_at_ms;
        let in_range = match range {
            None => true,
            Some((s, e)) => at.is_some_and(|at| at >= s && at <= e),
        };
        if range.is_some() && at.is_none() {
            impact.undated_events += 1;
        }
        let mut matched_units = 0i64;
        for line in parse_lines(&r.items) {
            let Some(index) = match_line(&line, items) else {
                continue;
            };
            let take = line.quantity.min(remaining[index]);
            if take <= 0 {
                continue;
            }
            remaining[index] -= take;
            by_line[index] += take;
            matched_units += take;
            let damage = parse_damage(take, line.damaged_quantity, &line.damage_log);
            let order_line = &items[index];
            let good_units = (take - damage.receive_damaged).max(0);
            let line_qty = order_line.quantity;
            let addon_per_unit = if line_qty > 0 {
                order_line.addon_amount / Decimal::from(line_qty)
            } else {
                Decimal::ZERO
            };
            let addon_cost_per_unit = if line_qty > 0 {
                order_line.addon_cost_amount / Decimal::from(line_qty)
            } else {
                Decimal::ZERO
            };
            if in_range {
                impact.value +=
                    order_line.price * Decimal::from(take) + addon_per_unit * Decimal::from(take);
                impact.receive_damaged_units += damage.receive_damaged;
                impact.cogs_reversal += addon_cost_per_unit * Decimal::from(good_units);
                impact.receive_damage_cost +=
                    addon_cost_per_unit * Decimal::from(damage.receive_damaged);
                match order_line.cost_snapshot {
                    Some(cost) => {
                        impact.cogs_reversal += cost * Decimal::from(good_units);
                        impact.receive_damage_cost += cost * Decimal::from(damage.receive_damaged);
                    }
                    None => {
                        impact.cogs_unavailable_units += good_units;
                        impact.receive_damage_unavailable_units += damage.receive_damaged;
                    }
                }
            }
            for (qty, event_at) in &damage.later_events {
                let event_in = match range {
                    None => event_at.is_some(),
                    Some((s, e)) => event_at.is_some_and(|at| at >= s && at <= e),
                };
                if !event_in {
                    continue;
                }
                impact.later_damage_events += 1;
                impact.later_damage_units += qty;
                match order_line.cost_snapshot {
                    Some(cost) => impact.later_damage_expense += cost * Decimal::from(*qty),
                    None => impact.later_damage_unavailable_units += qty,
                }
            }
        }
        if in_range && matched_units > 0 {
            impact.events += 1;
            impact.units += matched_units;
        }
    }
    (impact, by_line)
}

pub fn compute_received_return_impact(
    returns: &[ReceivedReturn],
    items: &[ReturnMatchItem],
    range: (i64, i64),
) -> ReceivedReturnImpact {
    walk(returns, items, Some(range)).0
}

pub fn received_return_quantities(
    returns: &[ReceivedReturn],
    items: &[ReturnMatchItem],
) -> Vec<i64> {
    walk(returns, items, None).1
}

pub fn received_return_value(returns: &[ReceivedReturn], items: &[ReturnMatchItem]) -> Decimal {
    walk(returns, items, None).0.value
}
