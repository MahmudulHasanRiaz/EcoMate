//! Inventory value/movement/stockouts. Node:
//! `analytics-inventory.service.ts` getValue/getMovement/getStockouts.
//! Unscoped value delegates closing to InventoryService.valuation()
//! (FIFO, delegated_valuation_total) and reconciles against the
//! reconstruction exactly as Node; scoped (warehouse/product/
//! variant) reconstructs from lots.
use axum::extract::{Extension, Query, State};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use super::context::{kpi_no_data, kpi_ok_date_basis, kpi_unavailable, kpi_zero, number, resolve};
use super::dto::{ApiError, FilterQuery, HandlerResult, inventory_pagination};
use super::handlers::{BusinessAnalyticsState, respond, tenant_uuid};
use super::inventory_fetch::{
    MOVEMENT_RATIONALE, delegated_valuation_total, fetch_all, meta, names, now_iso,
    reconcile_basis, reconstruct, validate_inventory,
};
use crate::tenant_middleware::TenantContext;

const VALUE_BASIS_STATEMENT: &str = "Inventory Value is reconstructed from CostingLot history: Σ over lots received on or before the valuation date of (quantity − consumed + restored) × unitCost.";
const LOST_SALES_NOTE: &str = "Lost sales are reported only for days with stock ≤ 0 where demand is measurable (recognised sales in the period); otherwise unavailable — never zero-filled.";
const CLOSING_ONLY_NOTE: &str = "Lot history is incomplete — value is shown on a closing-only basis from the current FIFO valuation. Opening, average, turnover and days of inventory are unavailable.";
const DATE_BASIS_VALUE: &str = "CostingLot receivedAt ≤ valuation date; consumptions − restorations by createdAt (FIFO history)";
const DATE_BASIS_COHORT: &str =
    "Delivered transition — the P&L cohort (net of return-event reversals)";
const DATE_BASIS_LEDGER: &str = "Ledger entry date (createdAt / performedAt), Dhaka day-end stock";

/// GET /api/business-analytics/inventory/value
pub async fn inventory_value(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_inventory(&q)?;
    let scoped = q.warehouse_id.is_some() || q.product_id.is_some() || q.variant_id.is_some();
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let (lots, inactive_excluded, cohort, _series) = fetch_all(&state, tenant_id, &q, &ctx).await?;
    let (open_value, _, _) = reconstruct(&lots, start - 1);
    let (reconstructed_close, _, _) = reconstruct(&lots, end);
    // Node getValue: unscoped closing DELEGATED to FIFO valuation,
    // reconciled vs reconstruction; scoped reconstructs.
    let (closing_value, basis, basis_reason) = if scoped {
        (reconstructed_close, "reconstructed", None)
    } else {
        let delegated =
            delegated_valuation_total(&state, tenant_id, q.category_id.clone(), q.search.clone())
                .await?;
        let (basis, reason) = reconcile_basis(reconstructed_close, delegated);
        (delegated, basis, reason)
    };
    let complete = basis == "reconstructed";
    let average = if complete {
        Some((open_value + closing_value) / Decimal::from(2))
    } else {
        None
    };
    let turnover = match average {
        Some(avg) if avg > Decimal::ZERO => Some(cohort.cogs / avg),
        _ => None,
    };
    let doi = turnover
        .filter(|t| *t > Decimal::ZERO)
        .map(|t| Decimal::from(ctx.range.period_days) / t);
    let money = |v: Decimal| {
        if v.is_zero() {
            kpi_zero("measured zero")
        } else {
            kpi_ok_date_basis(number(v), DATE_BASIS_VALUE)
        }
    };
    let ratio = |v: Option<Decimal>, empty: String| match v {
        None => kpi_unavailable(&empty),
        Some(v) => kpi_ok_date_basis(
            number(v),
            if complete {
                DATE_BASIS_COHORT
            } else {
                DATE_BASIS_VALUE
            },
        ),
    };
    let mut buckets = [
        ("0–30", 0i64, Some(30i64), 0i64, Decimal::ZERO),
        ("31–60", 31, Some(60), 0, Decimal::ZERO),
        ("61–90", 61, Some(90), 0, Decimal::ZERO),
        ("90+", 91, None, 0, Decimal::ZERO),
    ];
    for lot in &lots {
        if lot.received_at_ms > end {
            continue;
        }
        let remaining = lot.remaining_at(end);
        if remaining <= 0 {
            continue;
        }
        let age_days = ((end - lot.received_at_ms) / 86_400_000).max(0);
        if let Some(bucket) = buckets
            .iter_mut()
            .find(|(_, min, max, _, _)| age_days >= *min && max.is_none_or(|max| age_days <= max))
        {
            bucket.3 += remaining;
            bucket.4 += Decimal::from(remaining) * lot.unit_cost;
        }
    }
    let products: HashSet<&String> = lots.iter().map(|l| &l.product_id).collect();
    let data = json!({
        "periodDays": ctx.range.period_days,
        "reconstructedAt": now_iso(),
        "basis": basis,
        "basisNote": if complete { VALUE_BASIS_STATEMENT } else { CLOSING_ONLY_NOTE },
        "basisStatement": VALUE_BASIS_STATEMENT,
        "value": {
            "opening": if complete { money(open_value) } else { kpi_unavailable(CLOSING_ONLY_NOTE) },
            "closing": money(closing_value),
            "average": match average { Some(a) => money(a), None => kpi_unavailable(CLOSING_ONLY_NOTE) },
        },
        "turnover": ratio(turnover, basis_reason.clone().unwrap_or_else(|| "average unavailable — turnover withheld".into())),
        "doi": ratio(doi, basis_reason.clone().unwrap_or_else(|| "turnover unavailable — days of inventory withheld".into())),
        "cogs": {"amount": number(cohort.cogs), "dateBasis": DATE_BASIS_COHORT},
        "aging": {
            "buckets": buckets.iter().map(|(label, min, max, units, value)| json!({
                "label": label, "minDays": min, "maxDays": max,
                "units": units, "value": number(*value),
            })).collect::<Vec<_>>(),
            "dateBasis": DATE_BASIS_VALUE,
        },
        "coverage": {
            "lots": lots.len(),
            "products": products.len(),
            "inactiveExcluded": inactive_excluded,
        },
    });
    let coverage = json!({
        "basis": basis,
        "lots": lots.len(),
        "recognisedOrders": cohort.recognised_orders,
        "cogs": number(cohort.cogs),
    });
    respond(data, meta(&ctx, &q, coverage))
}

/// GET /api/business-analytics/inventory/movement
pub async fn inventory_movement(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_inventory(&q)?;
    let (page, page_size) = inventory_pagination(&q);
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let end = ctx.range.end_ms;
    let (lots, _inactive, cohort, series) = fetch_all(&state, tenant_id, &q, &ctx).await?;
    let mut closing_by_key: HashMap<String, i64> = HashMap::new();
    let mut key_order: Vec<String> = Vec::new();
    for lot in &lots {
        let key = format!(
            "{}|{}",
            lot.product_id,
            lot.variant_id.as_deref().unwrap_or("")
        );
        if !closing_by_key.contains_key(&key) {
            key_order.push(key.clone());
        }
        *closing_by_key.entry(key).or_default() += lot.remaining_at(end);
    }
    for key in cohort.units_by_key.keys() {
        if !key_order.contains(key) {
            key_order.push(key.clone());
        }
    }
    for key in series.keys() {
        if !key_order.contains(key) {
            key_order.push(key.clone());
        }
    }
    let product_ids: Vec<String> = key_order
        .iter()
        .map(|k| k.split('|').next().unwrap_or("").to_string())
        .collect();
    let name_map = names(&state, tenant_id, &product_ids).await?;
    let period_days = ctx.range.period_days;
    let mut rows: Vec<(Decimal, Value)> = key_order
        .iter()
        .map(|key| {
            let (product_id, variant_part) = key.split_once('|').unwrap_or((key, ""));
            let units_sold = cohort.units_by_key.get(key).map(|v| v.2).unwrap_or(0);
            let closing_units = closing_by_key.get(key).copied().unwrap_or(0);
            let doi = if units_sold > 0 {
                Some(Decimal::from(closing_units * period_days) / Decimal::from(units_sold))
            } else {
                None
            };
            let movement = if units_sold == 0 && closing_units > 0 {
                "Dead"
            } else {
                match doi {
                    None => "Slow", // DOI +inf
                    Some(d) if d <= Decimal::from(30) => "Fast",
                    Some(d) if d > Decimal::from(90) => "Slow",
                    Some(_) => "Normal",
                }
            };
            let denom = units_sold + closing_units;
            let sell_through = if denom > 0 {
                Some(Decimal::from(units_sold) / Decimal::from(denom))
            } else {
                None
            };
            let stockout_days = series
                .get(key)
                .map(|days| days.iter().filter(|s| **s <= 0).count() as i64)
                .unwrap_or(0);
            let name = name_map
                .get(product_id)
                .cloned()
                .unwrap_or_else(|| product_id.to_string());
            let sort_value = match q.sort.as_deref().unwrap_or("unitsSold") {
                "doi" => doi.unwrap_or(Decimal::MAX),
                "sellThrough" => sell_through.unwrap_or(Decimal::from(-1)),
                "stockoutDays" => Decimal::from(stockout_days),
                "unitsSold" => Decimal::from(units_sold),
                _ => Decimal::from(closing_units),
            };
            (
                sort_value,
                json!({
                    "productId": product_id,
                    "variantId": if variant_part.is_empty() { Value::Null } else { json!(variant_part) },
                    "name": name,
                    "unitsSold": units_sold,
                    "closingUnits": closing_units,
                    "doi": doi.map(number),
                    "movementClass": movement,
                    "policyLabel": format!("{movement} — classified by our default 30/90-day policy"),
                    "sellThrough": sell_through.map(number),
                    "stockoutDays": stockout_days,
                }),
            )
        })
        .filter(|(_, row)| {
            q.search.as_deref().is_none_or(|s| {
                row["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&s.to_lowercase())
            })
        })
        .collect();
    let dir = if q.dir.as_deref() == Some("asc") {
        1
    } else {
        -1
    };
    rows.sort_by(|a, b| {
        let ord = a.0.cmp(&b.0);
        if dir == 1 { ord } else { ord.reverse() }
    });
    let total = rows.len() as i64;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let slice: Vec<Value> = rows
        .into_iter()
        .skip(((page - 1) * page_size) as usize)
        .take(page_size as usize)
        .map(|(_, r)| r)
        .collect();
    let data = json!({
        "periodDays": period_days,
        "reconstructedAt": now_iso(),
        "policyLabel": "classified by our default 30/90-day policy",
        "policyRationale": MOVEMENT_RATIONALE,
        "rows": slice,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
    });
    respond(data, meta(&ctx, &q, json!({"rows": total})))
}

/// GET /api/business-analytics/inventory/stockouts
pub async fn inventory_stockouts(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_inventory(&q)?;
    let (page, page_size) = inventory_pagination(&q);
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let end = ctx.range.end_ms;
    let (lots, _inactive, cohort, series) = fetch_all(&state, tenant_id, &q, &ctx).await?;
    let mut key_order: Vec<String> = series.keys().cloned().collect();
    for key in cohort.units_by_key.keys() {
        if !key_order.contains(key) {
            key_order.push(key.clone());
        }
    }
    let product_ids: Vec<String> = key_order
        .iter()
        .map(|k| k.split('|').next().unwrap_or("").to_string())
        .collect();
    let name_map = names(&state, tenant_id, &product_ids).await?;
    let mut rows: Vec<Value> = key_order
        .iter()
        .map(|key| {
            let (product_id, variant_part) = key.split_once('|').unwrap_or((key, ""));
            let days = series.get(key).cloned().unwrap_or_default();
            json!({
                "productId": product_id,
                "variantId": if variant_part.is_empty() { Value::Null } else { json!(variant_part) },
                "name": name_map.get(product_id).cloned().unwrap_or_else(|| product_id.to_string()),
                "stockoutDays": days.iter().filter(|s| **s <= 0).count(),
                "coveredDays": days.len(),
            })
        })
        .filter(|row| {
            q.search.as_deref().is_none_or(|s| {
                row["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&s.to_lowercase())
            })
        })
        .collect();
    rows.sort_by(|a, b| {
        b["stockoutDays"]
            .as_i64()
            .unwrap_or(0)
            .cmp(&a["stockoutDays"].as_i64().unwrap_or(0))
    });
    let stockout_days: i64 = rows
        .iter()
        .map(|r| r["stockoutDays"].as_i64().unwrap_or(0))
        .sum();
    let products_affected = rows
        .iter()
        .filter(|r| r["stockoutDays"].as_i64().unwrap_or(0) > 0)
        .count();
    let units_sold: i64 = cohort.units_by_key.values().map(|v| v.2).sum();
    let (closing_value, closing_units, _) = reconstruct(&lots, end);
    let avg_unit_cost = if closing_units > 0 {
        closing_value / Decimal::from(closing_units)
    } else {
        Decimal::ZERO
    };
    let lost_sales = if stockout_days <= 0 {
        json!({
            "value": null, "state": "unavailable",
            "reason": "no stock-out days in range — no measurable lost sales",
            "lostUnits": null,
        })
    } else if units_sold <= 0 {
        json!({
            "value": null, "state": "unavailable",
            "reason": "demand not measurable — no recognised sales in the period to evidence demand",
            "lostUnits": null,
        })
    } else {
        let lost_units = Decimal::from(units_sold) / Decimal::from(ctx.range.period_days)
            * Decimal::from(stockout_days);
        json!({
            "value": number(lost_units * avg_unit_cost),
            "state": "estimated",
            "reason": format!("daily sales rate × {stockout_days} stock-out day(s) × avg unit cost"),
            "lostUnits": number(lost_units),
        })
    };
    let total = rows.len() as i64;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let slice: Vec<Value> = rows
        .into_iter()
        .skip(((page - 1) * page_size) as usize)
        .take(page_size as usize)
        .collect();
    let data = json!({
        "periodDays": ctx.range.period_days,
        "reconstructedAt": now_iso(),
        "stockoutDays": if total == 0 {
            kpi_no_data("no ledger coverage in range")
        } else if stockout_days == 0 {
            kpi_zero("no day closed at stock ≤ 0")
        } else {
            kpi_ok_date_basis(json!(stockout_days), DATE_BASIS_LEDGER)
        },
        "productsAffected": products_affected,
        "lostSales": lost_sales,
        "lostSalesNote": LOST_SALES_NOTE,
        "rows": slice,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
    });
    let coverage = json!({
        "stockoutDays": stockout_days,
        "productsAffected": products_affected,
    });
    respond(data, meta(&ctx, &q, coverage))
}
