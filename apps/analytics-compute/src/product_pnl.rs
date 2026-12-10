//! Product/variant P&L — Rust port of `computeProductPnl`
//! (`analytics-products.service.ts:278`, slice D audit 2026-12-10).
//!
//! Why this slice: it is the largest remaining pure-JS cohort compute in
//! business-analytics (P&L ladder already runs in this crate). Per cold
//! request it walks every delivery-recognised candidate order × line ×
//! combo component on the Node event loop, and its order-incidence marking
//! is O(lines × distinct-orders-per-variant) via
//! `acc.recognisedOrders.includes(orderId)` — quadratic for a hero product.
//! Here incidence is a `HashSet` (O(1) mark), money is `Decimal`
//! end-to-end (TS uses f64 shares/weights), and the work runs on the napi
//! AsyncTask pool via the boundary, off the event loop.
//!
//! Semantics reproduced exactly (see TS docblock): delivery-recognised
//! cohort + cross-period return reversal, combo expansion by
//! totalQuantity share (host attributes nothing), discount via the shared
//! `allocate_discount`, fulfillment/fees allocated by lineNet weight
//! (equal split when order nets to zero), COGS from frozen costSnapshot +
//! add-on cost only (never standardCost), uncosted lines reported,
//! missing shipping/fee coverage flags, insertion-ordered variant rows,
//! sorted recognised/return order ids.
//!
//! Documented deviations (same class as `pnl.rs`): Decimal division for
//! combo share / allocation weight is exact-rational, where TS f64 can
//! drift by <1 paisa on large cohorts; non-finite JS numbers cannot cross
//! the boundary (adapter maps them to "0", matching allocateDiscount's
//! clamp). Totals therefore foot exactly here and may differ from the JS
//! float result in the last paisa — parity tests must compare with a
//! 0.01 tolerance per figure, never bit-equality, until JS is retired.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

use crate::metric::{
    allocate_discount, resolve_return, resolve_revenue_event, RevenueEventInput, TimelineEntry,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductComponentInput {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub total_quantity: Decimal,
    #[serde(default)]
    pub category_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductLineInput {
    pub order_item_id: String,
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub price: Decimal,
    pub quantity: Decimal,
    pub cost_snapshot: Option<Decimal>,
    #[serde(default)]
    pub addon_amount: Option<Decimal>,
    #[serde(default)]
    pub addon_cost_amount: Option<Decimal>,
    pub source_warehouse_id: Option<String>,
    #[serde(default)]
    pub category_ids: Vec<String>,
    #[serde(default)]
    pub combo_components: Vec<ProductComponentInput>,
    pub marketing_cost: Decimal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductPaymentInput {
    pub amount: Decimal,
    pub status: String,
    #[serde(default)]
    pub fee_amount: Option<Decimal>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductOrderInput {
    pub id: String,
    pub subtotal: Decimal,
    pub discount: Decimal,
    /// "flat" | "percentage" (TS `discountType`).
    pub discount_type: String,
    pub status: String,
    #[serde(default)]
    pub timeline: Vec<TimelineEntry>,
    #[serde(default)]
    pub dispatch_delivered_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub shipping_cost: Option<Decimal>,
    pub items: Vec<ProductLineInput>,
    #[serde(default)]
    pub payments: Vec<ProductPaymentInput>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductScope {
    #[serde(default)]
    pub product_id: Option<String>,
    #[serde(default)]
    pub variant_id: Option<String>,
    #[serde(default)]
    pub category_id: Option<String>,
    #[serde(default)]
    pub warehouse_id: Option<String>,
    #[serde(default)]
    pub product_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductPnlInput {
    pub range: (DateTime<Utc>, DateTime<Utc>),
    pub orders: Vec<ProductOrderInput>,
    #[serde(default)]
    pub scope: Option<ProductScope>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UncostedLine {
    pub order_id: String,
    pub order_item_id: String,
    pub product_id: String,
    pub variant_id: Option<String>,
    pub quantity: Decimal,
    pub line_net: Decimal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductVariantAcc {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub gross: Decimal,
    pub discount: Decimal,
    pub returns: Decimal,
    pub cogs: Decimal,
    pub returned_cogs: Decimal,
    pub units: Decimal,
    pub returned_units: Decimal,
    pub marketing: Decimal,
    pub fulfillment: Decimal,
    pub fees: Decimal,
    pub uncosted_units: Decimal,
    pub uncosted_lines: u64,
    pub missing_shipping_cost: bool,
    pub missing_fee: bool,
    pub recognised_orders: Vec<String>,
    pub return_orders: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductPnlTotals {
    pub gross: Decimal,
    pub discount: Decimal,
    pub returns: Decimal,
    pub net: Decimal,
    pub cogs: Decimal,
    pub returned_cogs: Decimal,
    pub units: Decimal,
    pub marketing: Decimal,
    pub fulfillment: Decimal,
    pub fees: Decimal,
    pub contribution: Decimal,
    pub uncosted_units: Decimal,
    pub uncosted_lines: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductPnlResult {
    pub variants: Vec<ProductVariantAcc>,
    pub uncosted_lines: Vec<UncostedLine>,
    pub totals: ProductPnlTotals,
}

struct Attribution {
    product_id: String,
    variant_id: Option<String>,
    share: Decimal,
    units: Decimal,
    category_ids: Vec<String>,
}

fn expand_line(line: &ProductLineInput) -> Vec<Attribution> {
    if !line.combo_components.is_empty() {
        let total: Decimal = line.combo_components.iter().map(|c| c.total_quantity).sum();
        if !(total > Decimal::ZERO) {
            return Vec::new();
        }
        return line
            .combo_components
            .iter()
            .map(|c| Attribution {
                product_id: c.product_id.clone(),
                variant_id: c.variant_id.clone(),
                share: c.total_quantity / total,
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

fn matches_scope(
    attr: &Attribution,
    line: &ProductLineInput,
    scope: Option<&ProductScope>,
) -> bool {
    let Some(scope) = scope else { return true };
    if let Some(p) = &scope.product_id {
        if &attr.product_id != p {
            return false;
        }
    }
    if let Some(v) = &scope.variant_id {
        if attr.variant_id.as_deref() != Some(v.as_str()) {
            return false;
        }
    }
    if let Some(c) = &scope.category_id {
        if !attr.category_ids.iter().any(|x| x == c) {
            return false;
        }
    }
    if let Some(w) = &scope.warehouse_id {
        if line.source_warehouse_id.as_deref() != Some(w.as_str()) {
            return false;
        }
    }
    if let Some(ids) = &scope.product_ids {
        if !ids.iter().any(|x| x == &attr.product_id) {
            return false;
        }
    }
    true
}

struct AccWork {
    acc: ProductVariantAcc,
    recognised: HashSet<String>,
    returned: HashSet<String>,
}

fn in_range(at: Option<DateTime<Utc>>, range: (DateTime<Utc>, DateTime<Utc>)) -> bool {
    at.map(|t| t >= range.0 && t <= range.1).unwrap_or(false)
}

pub fn compute_product_pnl(input: &ProductPnlInput) -> ProductPnlResult {
    let mut order_index: HashMap<(String, Option<String>), usize> = HashMap::new();
    let mut work: Vec<AccWork> = Vec::new();
    let mut uncosted_lines: Vec<UncostedLine> = Vec::new();

    for order in &input.orders {
        let rev = resolve_revenue_event(&RevenueEventInput {
            timeline: &order.timeline,
            dispatch_delivered_at: order.dispatch_delivered_at,
            current_status: Some(&order.status),
        });
        let ret = resolve_return(&order.timeline, rev.revenue_date);
        let in_cohort = rev.recognised && in_range(rev.revenue_date, input.range);
        let in_return =
            rev.recognised && ret.reverses_revenue && in_range(ret.return_at, input.range);
        if !in_cohort && !in_return {
            continue; // TS skips per-attribution; same observable result.
        }

        let line_grosses: Vec<Decimal> = order
            .items
            .iter()
            .map(|i| i.price * i.quantity + i.addon_amount.unwrap_or(Decimal::ZERO))
            .collect();
        let effective_discount = if order.discount_type == "percentage" {
            order.subtotal * (order.discount / Decimal::from(100))
        } else {
            order.discount
        };
        let allocated = allocate_discount(&line_grosses, effective_discount);
        let line_nets: Vec<Decimal> = allocated.iter().map(|a| a.net).collect();
        let order_net: Decimal = line_nets.iter().sum();
        let n = order.items.len();
        let weights: Vec<Decimal> = if order_net > Decimal::ZERO {
            line_nets.iter().map(|net| *net / order_net).collect()
        } else if n > 0 {
            vec![Decimal::ONE / Decimal::from(n as u64); n]
        } else {
            Vec::new()
        };

        let paid_fees: Decimal = order
            .payments
            .iter()
            .filter(|p| p.status == "PAID")
            .map(|p| p.fee_amount.unwrap_or(Decimal::ZERO))
            .sum();
        let has_missing_fee = order
            .payments
            .iter()
            .any(|p| p.status == "PAID" && p.fee_amount.is_none());
        let shipping_cost = order.shipping_cost.unwrap_or(Decimal::ZERO);
        let missing_ship = order.shipping_cost.is_none();

        for (idx, line) in order.items.iter().enumerate() {
            let weight = weights.get(idx).copied().unwrap_or(Decimal::ZERO);
            for attr in expand_line(line) {
                if !matches_scope(&attr, line, input.scope.as_ref()) {
                    continue;
                }
                let key = (attr.product_id.clone(), attr.variant_id.clone());
                let pos = *order_index.entry(key).or_insert_with(|| {
                    work.push(AccWork {
                        acc: ProductVariantAcc {
                            product_id: attr.product_id.clone(),
                            variant_id: attr.variant_id.clone(),
                            gross: Decimal::ZERO,
                            discount: Decimal::ZERO,
                            returns: Decimal::ZERO,
                            cogs: Decimal::ZERO,
                            returned_cogs: Decimal::ZERO,
                            units: Decimal::ZERO,
                            returned_units: Decimal::ZERO,
                            marketing: Decimal::ZERO,
                            fulfillment: Decimal::ZERO,
                            fees: Decimal::ZERO,
                            uncosted_units: Decimal::ZERO,
                            uncosted_lines: 0,
                            missing_shipping_cost: false,
                            missing_fee: false,
                            recognised_orders: Vec::new(),
                            return_orders: Vec::new(),
                        },
                        recognised: HashSet::new(),
                        returned: HashSet::new(),
                    });
                    work.len() - 1
                });
                let w = &mut work[pos];
                if in_cohort {
                    let gross_share = line_grosses[idx] * attr.share;
                    let net_share = line_nets[idx] * attr.share;
                    w.acc.gross += gross_share;
                    w.acc.discount += gross_share - net_share;
                    w.acc.units += attr.units;
                    match line.cost_snapshot {
                        Some(cs) => w.acc.cogs += cs * line.quantity * attr.share,
                        None => {
                            w.acc.uncosted_units += attr.units;
                            w.acc.uncosted_lines += 1;
                            uncosted_lines.push(UncostedLine {
                                order_id: order.id.clone(),
                                order_item_id: line.order_item_id.clone(),
                                product_id: attr.product_id.clone(),
                                variant_id: attr.variant_id.clone(),
                                quantity: attr.units,
                                line_net: net_share,
                            });
                        }
                    }
                    w.acc.cogs += line.addon_cost_amount.unwrap_or(Decimal::ZERO) * attr.share;
                    w.acc.marketing += line.marketing_cost * attr.share;
                    w.acc.fulfillment += shipping_cost * weight * attr.share;
                    w.acc.fees += paid_fees * weight * attr.share;
                    if missing_ship && weight * attr.share > Decimal::ZERO {
                        w.acc.missing_shipping_cost = true;
                    }
                    if has_missing_fee && weight * attr.share > Decimal::ZERO {
                        w.acc.missing_fee = true;
                    }
                    w.recognised.insert(order.id.clone());
                }
                if in_return {
                    let net_share = line_nets[idx] * attr.share;
                    w.acc.returns += net_share;
                    w.acc.returned_units += attr.units;
                    if let Some(cs) = line.cost_snapshot {
                        w.acc.returned_cogs += cs * line.quantity * attr.share;
                    }
                    w.acc.returned_cogs +=
                        line.addon_cost_amount.unwrap_or(Decimal::ZERO) * attr.share;
                    w.recognised.insert(order.id.clone());
                    w.returned.insert(order.id.clone());
                }
            }
        }
    }

    let variants: Vec<ProductVariantAcc> = work
        .into_iter()
        .map(|w| {
            let mut acc = w.acc;
            let mut recognised: Vec<String> = w.recognised.into_iter().collect();
            recognised.sort();
            acc.recognised_orders = recognised;
            let mut returned: Vec<String> = w.returned.into_iter().collect();
            returned.sort();
            acc.return_orders = returned;
            acc
        })
        .collect();

    let sum = |pick: &dyn Fn(&ProductVariantAcc) -> Decimal| -> Decimal {
        variants.iter().map(pick).sum()
    };
    let gross = sum(&|a| a.gross);
    let discount = sum(&|a| a.discount);
    let returns = sum(&|a| a.returns);
    let cogs = sum(&|a| a.cogs);
    let returned_cogs = sum(&|a| a.returned_cogs);
    let marketing = sum(&|a| a.marketing);
    let fulfillment = sum(&|a| a.fulfillment);
    let fees = sum(&|a| a.fees);
    let net = gross - discount - returns;
    let totals = ProductPnlTotals {
        gross,
        discount,
        returns,
        net,
        cogs,
        returned_cogs,
        units: sum(&|a| a.units),
        marketing,
        fulfillment,
        fees,
        contribution: net - (cogs - returned_cogs) - fulfillment - fees - marketing,
        uncosted_units: sum(&|a| a.uncosted_units),
        uncosted_lines: variants.iter().map(|a| a.uncosted_lines).sum(),
    };
    ProductPnlResult {
        variants,
        uncosted_lines,
        totals,
    }
}

/// JSON boundary (money as strings, same contract as `boundary.rs`).
pub fn compute_product_pnl_json(input_json: &str) -> Result<String, crate::error::ComputeError> {
    let input: ProductPnlInput = serde_json::from_str(input_json).map_err(|e| {
        crate::error::ComputeError::InvalidInput(format!("invalid ProductPnlInput JSON: {e}"))
    })?;
    serde_json::to_string(&compute_product_pnl(&input)).map_err(|e| {
        crate::error::ComputeError::InvalidInput(format!(
            "failed to serialize ProductPnlResult: {e}"
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::parse_timestamp;
    use rust_decimal_macros::dec;

    fn range() -> (DateTime<Utc>, DateTime<Utc>) {
        (
            parse_timestamp("2026-09-01T00:00:00Z").unwrap(),
            parse_timestamp("2026-09-30T23:59:59Z").unwrap(),
        )
    }
    fn line(pid: &str, price: Decimal, qty: Decimal, cost: Option<Decimal>) -> ProductLineInput {
        ProductLineInput {
            order_item_id: format!("li-{pid}"),
            product_id: Some(pid.into()),
            variant_id: None,
            price,
            quantity: qty,
            cost_snapshot: cost,
            addon_amount: None,
            addon_cost_amount: None,
            source_warehouse_id: None,
            category_ids: vec![],
            combo_components: vec![],
            marketing_cost: Decimal::ZERO,
        }
    }
    fn order(
        id: &str,
        items: Vec<ProductLineInput>,
        timeline: Vec<TimelineEntry>,
    ) -> ProductOrderInput {
        ProductOrderInput {
            id: id.into(),
            subtotal: dec!(1000),
            discount: dec!(100),
            discount_type: "flat".into(),
            status: "Delivered".into(),
            timeline,
            dispatch_delivered_at: None,
            shipping_cost: Some(dec!(60)),
            items,
            payments: vec![ProductPaymentInput {
                amount: dec!(960),
                status: "PAID".into(),
                fee_amount: Some(dec!(10)),
            }],
        }
    }
    fn delivered() -> Vec<TimelineEntry> {
        vec![TimelineEntry::from_raw("Delivered", "2026-09-10T10:00:00Z")]
    }

    #[test]
    fn delivered_order_discount_fees_fulfillment_allocated() {
        // gross 1000, discount 100 → net 900; cogs 2*60=120;
        // contribution = 900-120-60-10 = 710.
        let input = ProductPnlInput {
            range: range(),
            orders: vec![order(
                "o1",
                vec![line("p1", dec!(500), dec!(2), Some(dec!(60)))],
                delivered(),
            )],
            scope: None,
        };
        let r = compute_product_pnl(&input);
        assert_eq!(r.variants.len(), 1);
        assert_eq!(r.totals.gross, dec!(1000));
        assert_eq!(r.totals.discount, dec!(100));
        assert_eq!(r.totals.net, dec!(900));
        assert_eq!(r.totals.cogs, dec!(120));
        assert_eq!(r.totals.contribution, dec!(710));
        assert_eq!(r.variants[0].recognised_orders, vec!["o1".to_string()]);
    }

    #[test]
    fn undelivered_order_contributes_no_row() {
        let mut o = order(
            "o2",
            vec![line("p1", dec!(500), dec!(1), Some(dec!(60)))],
            vec![],
        );
        o.status = "Pending".into();
        let r = compute_product_pnl(&ProductPnlInput {
            range: range(),
            orders: vec![o],
            scope: None,
        });
        assert!(r.variants.is_empty());
        assert_eq!(r.totals.net, Decimal::ZERO);
    }

    #[test]
    fn cross_period_return_reverses_without_cohort() {
        // Delivered in August, returned in September range.
        let tl = vec![
            TimelineEntry::from_raw("Delivered", "2026-08-20T10:00:00Z"),
            TimelineEntry::from_raw("Returned", "2026-09-05T10:00:00Z"),
        ];
        let r = compute_product_pnl(&ProductPnlInput {
            range: range(),
            orders: vec![order(
                "o3",
                vec![line("p1", dec!(500), dec!(2), Some(dec!(60)))],
                tl,
            )],
            scope: None,
        });
        assert_eq!(r.totals.gross, Decimal::ZERO);
        assert_eq!(r.totals.returns, dec!(900));
        assert_eq!(r.totals.returned_cogs, dec!(120));
        assert_eq!(r.variants[0].return_orders, vec!["o3".to_string()]);
    }

    #[test]
    fn combo_expands_by_quantity_share_host_attributes_nothing() {
        let mut host = line("combo", dec!(1000), dec!(1), Some(dec!(999)));
        host.combo_components = vec![
            ProductComponentInput {
                product_id: "a".into(),
                variant_id: None,
                total_quantity: dec!(3),
                category_ids: vec![],
            },
            ProductComponentInput {
                product_id: "b".into(),
                variant_id: None,
                total_quantity: dec!(1),
                category_ids: vec![],
            },
        ];
        let r = compute_product_pnl(&ProductPnlInput {
            range: range(),
            orders: vec![order("o4", vec![host], delivered())],
            scope: None,
        });
        assert_eq!(r.variants.len(), 2);
        assert_eq!(r.variants[0].product_id, "a");
        assert_eq!(r.variants[0].gross, dec!(750));
        assert_eq!(r.variants[1].gross, dec!(250));
        assert_eq!(r.totals.units, dec!(4));
    }

    #[test]
    fn uncosted_line_reported_never_backfilled() {
        let r = compute_product_pnl(&ProductPnlInput {
            range: range(),
            orders: vec![order(
                "o5",
                vec![line("p1", dec!(500), dec!(2), None)],
                delivered(),
            )],
            scope: None,
        });
        assert_eq!(r.totals.cogs, Decimal::ZERO);
        assert_eq!(r.totals.uncosted_units, dec!(2));
        assert_eq!(r.uncosted_lines.len(), 1);
        assert_eq!(r.uncosted_lines[0].line_net, dec!(900));
    }

    #[test]
    fn manual_line_without_product_is_ignored() {
        let mut manual = line("x", dec!(100), dec!(1), None);
        manual.product_id = None;
        let r = compute_product_pnl(&ProductPnlInput {
            range: range(),
            orders: vec![order("o6", vec![manual], delivered())],
            scope: None,
        });
        assert!(r.variants.is_empty());
    }

    #[test]
    fn scope_filters_and_missing_coverage_flags() {
        let mut o = order(
            "o7",
            vec![
                line("p1", dec!(500), dec!(1), Some(dec!(60))),
                line("p2", dec!(500), dec!(1), Some(dec!(60))),
            ],
            delivered(),
        );
        o.shipping_cost = None;
        o.payments[0].fee_amount = None;
        let r = compute_product_pnl(&ProductPnlInput {
            range: range(),
            orders: vec![o],
            scope: Some(ProductScope {
                product_id: Some("p2".into()),
                ..Default::default()
            }),
        });
        assert_eq!(r.variants.len(), 1);
        assert_eq!(r.variants[0].product_id, "p2");
        assert!(r.variants[0].missing_shipping_cost);
        assert!(r.variants[0].missing_fee);
    }

    #[test]
    fn json_boundary_money_as_strings() {
        let json = r#"{"range":["2026-09-01T00:00:00Z","2026-09-30T23:59:59Z"],"orders":[]}"#;
        let out = compute_product_pnl_json(json).unwrap();
        assert!(out.contains("\"gross\":\"0\""), "{out}");
        assert!(compute_product_pnl_json("{nope").is_err());
    }
}
