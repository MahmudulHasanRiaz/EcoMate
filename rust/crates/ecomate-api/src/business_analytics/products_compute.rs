//! Product P&L compute. Node: `analytics-products.service.ts`
//! computeProductPnl/expandLine/rollUpParent.
use rust_decimal::Decimal;
use std::collections::{HashMap, HashSet};

use super::cohort::{OrderItem, OrderRow};
use super::metric::{allocate_discount, resolve_return, resolve_revenue_event};

#[derive(Clone, Default)]
pub struct VariantAcc {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub gross: Decimal,
    pub discount: Decimal,
    pub returns: Decimal,
    pub cogs: Decimal,
    pub returned_cogs: Decimal,
    pub units: i64,
    pub returned_units: i64,
    pub marketing: Decimal,
    pub fulfillment: Decimal,
    pub fees: Decimal,
    pub uncosted_units: i64,
    pub uncosted_lines: i64,
    pub missing_shipping_cost: bool,
    pub missing_fee: bool,
    pub recognised_orders: Vec<String>,
    pub return_orders: Vec<String>,
}

pub struct UncostedLine {
    pub order_id: String,
    pub order_item_id: String,
    pub product_id: String,
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub line_net: Decimal,
}

pub struct ProductPnl {
    pub variants: Vec<VariantAcc>,
    pub uncosted: Vec<UncostedLine>,
    pub totals_net: Decimal,
    pub totals_contribution: Decimal,
    pub totals_units: i64,
    pub totals_uncosted_units: i64,
    pub totals_uncosted_lines: i64,
}

#[derive(Clone, Default)]
pub struct Scope {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub category_id: Option<String>,
    pub warehouse_id: Option<String>,
    pub product_ids: Option<HashSet<String>>,
}

struct Attribution {
    product_id: String,
    variant_id: Option<String>,
    share: Decimal,
    units: i64,
    category_ids: Vec<String>,
}

fn expand_line(line: &OrderItem) -> Vec<Attribution> {
    if !line.combo_components.is_empty() {
        let total: i64 = line.combo_components.iter().map(|c| c.total_quantity).sum();
        if total <= 0 {
            return Vec::new();
        }
        return line
            .combo_components
            .iter()
            .map(|c| Attribution {
                product_id: c.product_id.clone(),
                variant_id: c.variant_id.clone(),
                share: Decimal::from(c.total_quantity) / Decimal::from(total),
                units: c.total_quantity,
                category_ids: c.category_ids.clone(),
            })
            .collect();
    }
    match &line.product_id {
        None => Vec::new(),
        Some(pid) => vec![Attribution {
            product_id: pid.clone(),
            variant_id: line.variant_id.clone(),
            share: Decimal::ONE,
            units: line.quantity,
            category_ids: line.category_ids.clone(),
        }],
    }
}

fn matches_scope(attr: &Attribution, line: &OrderItem, scope: &Scope) -> bool {
    if let Some(p) = &scope.product_id
        && attr.product_id != *p
    {
        return false;
    }
    if let Some(v) = &scope.variant_id
        && attr.variant_id.as_deref() != Some(v.as_str())
    {
        return false;
    }
    if let Some(c) = &scope.category_id
        && !attr.category_ids.contains(c)
    {
        return false;
    }
    if let Some(w) = &scope.warehouse_id
        && line.source_warehouse_id.as_deref() != Some(w.as_str())
    {
        return false;
    }
    if let Some(ids) = &scope.product_ids
        && !ids.contains(&attr.product_id)
    {
        return false;
    }
    true
}

pub fn compute_product_pnl(
    orders: &[OrderRow],
    start_ms: i64,
    end_ms: i64,
    scope: &Scope,
) -> ProductPnl {
    let mut accs: HashMap<String, VariantAcc> = HashMap::new();
    let mut order_keys: Vec<String> = Vec::new();
    let mut uncosted = Vec::new();
    let in_range = |at: Option<i64>| at.is_some_and(|d| d >= start_ms && d <= end_ms);
    for order in orders {
        let rev = resolve_revenue_event(
            &order.timeline,
            order.dispatch_delivered_at_ms,
            &order.status_name,
        );
        let ret = resolve_return(&order.timeline, rev.revenue_date_ms);
        let in_cohort = rev.recognised && in_range(rev.revenue_date_ms);
        let in_return = rev.recognised && ret.reverses_revenue && in_range(ret.return_at_ms);
        if !in_cohort && !in_return {
            continue;
        }
        let grosses = order.line_grosses();
        let allocated = allocate_discount(&grosses, order.effective_discount());
        let nets: Vec<Decimal> = allocated.iter().map(|(_, net)| *net).collect();
        let order_net: Decimal = nets.iter().sum();
        let n = order.items.len();
        let weights: Vec<Decimal> = if order_net > Decimal::ZERO {
            nets.iter().map(|net| *net / order_net).collect()
        } else if n > 0 {
            vec![Decimal::ONE / Decimal::from(n as i64); n]
        } else {
            Vec::new()
        };
        let paid_fees: Decimal = order
            .payments
            .iter()
            .filter(|p| p.status == "PAID")
            .map(|p| p.fee_amount.unwrap_or_default())
            .sum();
        let has_missing_fee = order
            .payments
            .iter()
            .any(|p| p.status == "PAID" && p.fee_amount.is_none());
        let shipping_cost = order.shipping_cost.unwrap_or_default();
        let missing_ship = order.shipping_cost.is_none();
        for (idx, line) in order.items.iter().enumerate() {
            let weight = weights.get(idx).copied().unwrap_or_default();
            for attr in expand_line(line) {
                if !matches_scope(&attr, line, scope) {
                    continue;
                }
                let key = format!(
                    "{}::{}",
                    attr.product_id,
                    attr.variant_id.as_deref().unwrap_or("")
                );
                let acc = accs.entry(key.clone()).or_insert_with(|| {
                    order_keys.push(key);
                    VariantAcc {
                        product_id: attr.product_id.clone(),
                        variant_id: attr.variant_id.clone(),
                        ..Default::default()
                    }
                });
                if in_cohort {
                    let gross_share = grosses[idx] * attr.share;
                    let net_share = nets[idx] * attr.share;
                    acc.gross += gross_share;
                    acc.discount += gross_share - net_share;
                    acc.units += attr.units;
                    match line.cost_snapshot {
                        Some(cs) => {
                            acc.cogs += cs * Decimal::from(line.quantity) * attr.share;
                        }
                        None => {
                            acc.uncosted_units += attr.units;
                            acc.uncosted_lines += 1;
                            uncosted.push(UncostedLine {
                                order_id: order.id.clone(),
                                order_item_id: line.id.clone(),
                                product_id: attr.product_id.clone(),
                                variant_id: attr.variant_id.clone(),
                                quantity: attr.units,
                                line_net: net_share,
                            });
                        }
                    }
                    acc.cogs += line.addon_cost_amount * attr.share;
                    acc.marketing += line.marketing_cost * attr.share;
                    acc.fulfillment += shipping_cost * weight * attr.share;
                    acc.fees += paid_fees * weight * attr.share;
                    if missing_ship && weight * attr.share > Decimal::ZERO {
                        acc.missing_shipping_cost = true;
                    }
                    if has_missing_fee && weight * attr.share > Decimal::ZERO {
                        acc.missing_fee = true;
                    }
                    if !acc.recognised_orders.contains(&order.id) {
                        acc.recognised_orders.push(order.id.clone());
                    }
                }
                if in_return {
                    acc.returns += nets[idx] * attr.share;
                    acc.returned_units += attr.units;
                    if let Some(cs) = line.cost_snapshot {
                        acc.returned_cogs += cs * Decimal::from(line.quantity) * attr.share;
                    }
                    acc.returned_cogs += line.addon_cost_amount * attr.share;
                    if !acc.recognised_orders.contains(&order.id) {
                        acc.recognised_orders.push(order.id.clone());
                    }
                    if !acc.return_orders.contains(&order.id) {
                        acc.return_orders.push(order.id.clone());
                    }
                }
            }
        }
    }
    let mut variants: Vec<VariantAcc> = order_keys.iter().filter_map(|k| accs.remove(k)).collect();
    for v in &mut variants {
        v.recognised_orders.sort();
        v.return_orders.sort();
    }
    let sum = |pick: fn(&VariantAcc) -> Decimal| variants.iter().map(pick).sum::<Decimal>();
    let gross = sum(|a| a.gross);
    let discount = sum(|a| a.discount);
    let returns = sum(|a| a.returns);
    let net = gross - discount - returns;
    let contribution = net
        - (sum(|a| a.cogs) - sum(|a| a.returned_cogs))
        - sum(|a| a.fulfillment)
        - sum(|a| a.fees)
        - sum(|a| a.marketing);
    ProductPnl {
        totals_net: net,
        totals_contribution: contribution,
        totals_units: variants.iter().map(|a| a.units).sum(),
        totals_uncosted_units: variants.iter().map(|a| a.uncosted_units).sum(),
        totals_uncosted_lines: variants.iter().map(|a| a.uncosted_lines).sum(),
        variants,
        uncosted,
    }
}

pub struct Parent {
    pub gross: Decimal,
    pub discount: Decimal,
    pub returns: Decimal,
    pub net: Decimal,
    pub cogs: Decimal,
    pub returned_cogs: Decimal,
    pub units: i64,
    pub marketing: Decimal,
    pub fulfillment: Decimal,
    pub fees: Decimal,
    pub contribution: Decimal,
    pub margin: Option<Decimal>,
    pub recognised_orders: Vec<String>,
    pub return_orders: Vec<String>,
    pub return_rate: Option<Decimal>,
    pub uncosted_units: i64,
    pub uncosted_lines: i64,
    pub missing_shipping_cost: bool,
    pub missing_fee: bool,
}

pub fn roll_up_parent(children: &[VariantAcc]) -> Parent {
    let sum = |pick: fn(&VariantAcc) -> Decimal| children.iter().map(pick).sum::<Decimal>();
    let gross = sum(|a| a.gross);
    let discount = sum(|a| a.discount);
    let returns = sum(|a| a.returns);
    let net = gross - discount - returns;
    let cogs = sum(|a| a.cogs);
    let returned_cogs = sum(|a| a.returned_cogs);
    let contribution = net
        - (cogs - returned_cogs)
        - sum(|a| a.fulfillment)
        - sum(|a| a.fees)
        - sum(|a| a.marketing);
    let mut recognised: Vec<String> = children
        .iter()
        .flat_map(|a| a.recognised_orders.clone())
        .collect();
    recognised.sort();
    recognised.dedup();
    let mut returned: Vec<String> = children
        .iter()
        .flat_map(|a| a.return_orders.clone())
        .collect();
    returned.sort();
    returned.dedup();
    Parent {
        gross,
        discount,
        returns,
        net,
        cogs,
        returned_cogs,
        units: children.iter().map(|a| a.units).sum(),
        marketing: sum(|a| a.marketing),
        fulfillment: sum(|a| a.fulfillment),
        fees: sum(|a| a.fees),
        contribution,
        margin: if net > Decimal::ZERO {
            Some(contribution / net)
        } else {
            None
        },
        return_rate: if recognised.is_empty() {
            None
        } else {
            Some(Decimal::from(returned.len() as i64) / Decimal::from(recognised.len() as i64))
        },
        recognised_orders: recognised,
        return_orders: returned,
        uncosted_units: children.iter().map(|a| a.uncosted_units).sum(),
        uncosted_lines: children.iter().map(|a| a.uncosted_lines).sum(),
        missing_shipping_cost: children.iter().any(|a| a.missing_shipping_cost),
        missing_fee: children.iter().any(|a| a.missing_fee),
    }
}
