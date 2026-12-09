//! Received-return impact — pure port of
//! `apps/backend/src/common/finance/return-impact.ts`.
//!
//! Locked principle D1: return flows never mutate order totals/items.
//! Every deduction is derived at calculation time from the Return rows
//! that have actually been received (RECEIVED/RESTOCKED/CLOSED) and the
//! order line's unit price + cost snapshot.
//!
//! Event dating: `Return.receivedAt` (first receipt). Undated receipts are
//! counted but never dated into a period, and they consume their line's
//! remaining quantity so a dated sibling can never double-deduct the same
//! units. Prior periods are never rewritten.

use chrono::{DateTime, Utc};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

pub const RECEIVED_RETURN_STATUSES: [&str; 3] = ["RECEIVED", "RESTOCKED", "CLOSED"];

fn is_received(status: &str) -> bool {
    RECEIVED_RETURN_STATUSES.contains(&status)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReturnDamagePhase {
    Receive,
    Later,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReturnDamageLogEntry {
    pub qty: Decimal,
    pub at: Option<DateTime<Utc>>,
    pub phase: ReturnDamagePhase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivedReturnLine {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    /// TS `Number(it.quantity)` — kept as `Decimal` (real data is integral;
    /// fractional values flow through `take` exactly as in TS).
    pub quantity: Decimal,
    pub damaged_quantity: Decimal,
    pub damage_log: Vec<ReturnDamageLogEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedReturnDamage {
    pub line_quantity: i64,
    pub receive_damaged: i64,
    pub later_damaged: i64,
    pub later_events: Vec<LaterDamageEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaterDamageEvent {
    pub qty: i64,
    pub at: Option<DateTime<Utc>>,
}

fn floor_nonneg(value: Decimal) -> i64 {
    if value <= Decimal::ZERO {
        0
    } else {
        value.floor().to_i64().unwrap_or(0)
    }
}

/// Damage split for one Return line. `damagedQuantity` is authoritative for
/// the total; the log supplies event dating. A legacy line with
/// damagedQuantity but no log is treated as receive-time damage
/// (conservative: no COGS reversal).
pub fn parse_return_damage(
    quantity: Decimal,
    damaged_quantity: Decimal,
    damage_log: &[ReturnDamageLogEntry],
) -> ParsedReturnDamage {
    let line_quantity = floor_nonneg(quantity);
    let damaged_total = floor_nonneg(damaged_quantity).min(line_quantity);
    let logged: Vec<(i64, Option<DateTime<Utc>>, ReturnDamagePhase)> = damage_log
        .iter()
        .map(|e| (floor_nonneg(e.qty), e.at, e.phase))
        .filter(|(qty, _, _)| *qty > 0)
        .collect();

    if logged.is_empty() {
        return ParsedReturnDamage {
            line_quantity,
            receive_damaged: damaged_total,
            later_damaged: 0,
            later_events: vec![],
        };
    }

    let logged_receive: i64 = logged
        .iter()
        .filter(|(_, _, p)| *p == ReturnDamagePhase::Receive)
        .map(|(q, _, _)| *q)
        .sum();
    let logged_later: Vec<&(i64, Option<DateTime<Utc>>, ReturnDamagePhase)> = logged
        .iter()
        .filter(|(_, _, p)| *p == ReturnDamagePhase::Later)
        .collect();
    let logged_later_qty: i64 = logged_later.iter().map(|(q, _, _)| *q).sum();
    // damagedQuantity is the source of truth. Any unlogged remainder is
    // treated as receive-time damage so stock is never assumed restocked.
    let unlogged = (damaged_total - logged_receive - logged_later_qty).max(0);
    let receive_damaged = (logged_receive + unlogged).min(line_quantity);
    let later_capacity = (line_quantity - receive_damaged).max(0);
    let mut later_left = (damaged_total - receive_damaged).min(later_capacity);
    let mut later_events: Vec<LaterDamageEvent> = vec![];
    for (qty, at, _) in logged_later {
        if later_left <= 0 {
            break;
        }
        let take = (*qty).min(later_left);
        later_left -= take;
        later_events.push(LaterDamageEvent { qty: take, at: *at });
    }
    let later_damaged = later_events.iter().map(|e| e.qty).sum();
    ParsedReturnDamage {
        line_quantity,
        receive_damaged,
        later_damaged,
        later_events,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceivedReturnEvent {
    pub id: String,
    pub status: String,
    pub received_at: Option<DateTime<Utc>>,
    /// Raw `Return.items` JSON, parsed defensively upstream: only lines
    /// with a product id and a quantity > 0 survive (TS `parseLines`).
    pub items: Vec<ReceivedReturnLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReturnMatchItem {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub price: Decimal,
    pub quantity: Decimal,
    pub cost_snapshot: Option<Decimal>,
    pub addon_amount: Option<Decimal>,
    pub addon_cost_amount: Option<Decimal>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceivedReturnImpact {
    /// Dated, in-range returns that matched at least one order line.
    pub events: u64,
    /// Received returns with no usable date (never dated into a period).
    pub undated_events: u64,
    pub units: Decimal,
    pub value: Decimal,
    pub cogs_reversal: Decimal,
    pub cogs_unavailable_units: Decimal,
    /// In-range units received damaged (never restocked).
    pub receive_damaged_units: i64,
    /// Cost of in-range receive-damaged units — never reversed.
    pub receive_damage_cost: Decimal,
    pub receive_damage_unavailable_units: i64,
    /// Later-damaged units whose damage date falls inside the range.
    pub later_damage_units: i64,
    /// Cost re-expensed at the later damage date (event-dated).
    pub later_damage_expense: Decimal,
    pub later_damage_unavailable_units: i64,
    /// Number of later-damage log entries dated inside the range.
    pub later_damage_events: u64,
}

/// Index of the order line a return line refers to, or -1.
fn match_line(return_line: &ReceivedReturnLine, order_items: &[ReturnMatchItem]) -> i64 {
    let candidates: Vec<(usize, &ReturnMatchItem)> = order_items
        .iter()
        .enumerate()
        .filter(|(_, item)| item.product_id == return_line.product_id)
        .collect();
    if candidates.is_empty() {
        return -1;
    }
    if return_line.variant_id.is_some() {
        return candidates
            .iter()
            .find(|(_, item)| item.variant_id == return_line.variant_id)
            .map(|(i, _)| *i as i64)
            .unwrap_or(-1);
    }
    // No variant on the return line: an exact simple-product line wins; with
    // a single candidate there is nothing to disambiguate.
    if let Some((i, _)) = candidates
        .iter()
        .find(|(_, item)| item.variant_id.is_none())
    {
        return *i as i64;
    }
    if candidates.len() == 1 {
        return candidates[0].0 as i64;
    }
    -1
}

fn in_range_of(date: DateTime<Utc>, range: Option<&(DateTime<Utc>, DateTime<Utc>)>) -> bool {
    match range {
        None => true,
        Some((start, end)) => date >= *start && date <= *end,
    }
}

struct WalkResult {
    impact: ReceivedReturnImpact,
    /// Cumulative received quantity per order line (all dates).
    by_line: Vec<Decimal>,
}

fn walk(
    returns: &[ReceivedReturnEvent],
    order_items: &[ReturnMatchItem],
    range: Option<&(DateTime<Utc>, DateTime<Utc>)>,
) -> WalkResult {
    let mut remaining: Vec<Decimal> = order_items
        .iter()
        .map(|item| {
            if item.quantity > Decimal::ZERO {
                item.quantity
            } else {
                Decimal::ZERO
            }
        })
        .collect();
    let mut by_line: Vec<Decimal> = order_items.iter().map(|_| Decimal::ZERO).collect();

    // Undated first: they consume quantity but never invent a period.
    // Stable sort (Rust `sort_by` is stable, like V8's `Array.sort`).
    let mut ordered: Vec<(&ReceivedReturnEvent, Option<DateTime<Utc>>)> = returns
        .iter()
        .filter(|r| is_received(&r.status))
        .map(|r| (r, r.received_at))
        .collect();
    ordered.sort_by(|a, b| match (a.1, b.1) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (Some(_), None) => std::cmp::Ordering::Greater,
        (Some(x), Some(y)) => x.cmp(&y),
    });

    let mut impact = ReceivedReturnImpact::default();

    for (r, at) in ordered {
        let in_range = match range {
            None => true,
            Some((start, end)) => matches!(at, Some(d) if d >= *start && d <= *end),
        };
        if range.is_some() && at.is_none() {
            impact.undated_events += 1;
        }

        let mut matched_units = Decimal::ZERO;
        for line in r
            .items
            .iter()
            .filter(|l| l.product_id.is_some() && l.quantity > Decimal::ZERO)
        {
            let index = match_line(line, order_items);
            if index < 0 {
                continue;
            }
            let index = index as usize;
            let take = line.quantity.min(remaining[index]);
            if take <= Decimal::ZERO {
                continue;
            }
            remaining[index] -= take;
            by_line[index] += take;
            matched_units += take;

            let damage = parse_return_damage(take, line.damaged_quantity, &line.damage_log);
            let order_line = &order_items[index];
            let price = order_line.price;
            let cost = order_line.cost_snapshot;
            let good_units = (take - Decimal::from(damage.receive_damaged)).max(Decimal::ZERO);
            // Customization add-ons (frozen line totals, spread per unit).
            let line_qty = order_line.quantity;
            let addon_per_unit = if line_qty > Decimal::ZERO {
                order_line.addon_amount.unwrap_or(Decimal::ZERO) / line_qty
            } else {
                Decimal::ZERO
            };
            let addon_cost_per_unit = if line_qty > Decimal::ZERO {
                order_line.addon_cost_amount.unwrap_or(Decimal::ZERO) / line_qty
            } else {
                Decimal::ZERO
            };

            if in_range {
                // `addon_per_unit` can be a repeating decimal (frozen total
                // spread over units), so the money products are rounded to
                // the paisa here — same rule as the P&L kept-share terms:
                // a money figure must be a whole number of paisa.
                // `price * take` and `cost * units` are already exact cents.
                impact.value += crate::money::round2(price * take + addon_per_unit * take);
                impact.receive_damaged_units += damage.receive_damaged;
                impact.cogs_reversal += crate::money::round2(addon_cost_per_unit * good_units);
                impact.receive_damage_cost += crate::money::round2(
                    addon_cost_per_unit * Decimal::from(damage.receive_damaged),
                );
                if let Some(c) = cost {
                    impact.cogs_reversal += c * good_units;
                    impact.receive_damage_cost += c * Decimal::from(damage.receive_damaged);
                } else {
                    impact.cogs_unavailable_units += good_units;
                    impact.receive_damage_unavailable_units += damage.receive_damaged;
                }
            }

            // Later damage is dated by the damage event itself — it must land
            // in the period it happened even when the receipt belongs to an
            // earlier period.
            for event in &damage.later_events {
                let Some(event_at) = event.at else { continue };
                if !in_range_of(event_at, range) {
                    continue;
                }
                impact.later_damage_events += 1;
                impact.later_damage_units += event.qty;
                if let Some(c) = cost {
                    impact.later_damage_expense += c * Decimal::from(event.qty);
                } else {
                    impact.later_damage_unavailable_units += event.qty;
                }
            }
        }

        if in_range && matched_units > Decimal::ZERO {
            impact.events += 1;
            impact.units += matched_units;
        }
    }

    WalkResult { impact, by_line }
}

pub fn compute_received_return_impact(
    returns: &[ReceivedReturnEvent],
    order_items: &[ReturnMatchItem],
    range: Option<(DateTime<Utc>, DateTime<Utc>)>,
) -> ReceivedReturnImpact {
    walk(returns, order_items, range.as_ref()).impact
}

/// Cumulative received-return quantity per order line (all dates) — the kept
/// quantity for partial-delivery recognition.
pub fn received_return_quantities(
    returns: &[ReceivedReturnEvent],
    order_items: &[ReturnMatchItem],
) -> Vec<Decimal> {
    walk(returns, order_items, None).by_line
}

/// All-time received return value (status-based, no period). Used by the
/// order-due derivation: a received return reduces the customer obligation
/// regardless of which analytics period it lands in.
pub fn received_return_value(
    returns: &[ReceivedReturnEvent],
    order_items: &[ReturnMatchItem],
) -> Decimal {
    walk(returns, order_items, None).impact.value
}
