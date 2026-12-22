//! Reconciliation checks R1–R18 + W1–W12 (R13 deferred warn).
//! Node: `analytics-reconciliation.service.ts`.
use axum::extract::{Extension, Query, State};
use ecomate_domain::analytics::dhaka_date_parts;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use super::context::{build_meta, number, resolve};
use super::dto::{FilterQuery, HandlerResult, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, respond, tenant_uuid};
use super::handlers_fulfillment::settle_order;
use super::handlers_pnl::build_pnl;
use super::metric::{recognition_group, resolve_partial, resolve_return, resolve_revenue_event};
use super::pnl::{envelop, segment_filter};
use super::products_compute::{Scope, compute_product_pnl, roll_up_parent};
use crate::tenant_middleware::TenantContext;

use super::recon_checks::{check, dec_of, eq};

/// GET /api/business-analytics/reconciliation
pub async fn reconciliation(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let pnl_result = build_pnl(&state, tenant_id, &q, &ctx).await?;
    let pnl_env = envelop(&pnl_result, &ctx, &q);
    let lines = &pnl_env["data"]["lines"];
    let ladder = |key: &str| dec_of(&lines[key]["value"]);
    let bridge = pnl_env["data"]["bridge"].clone();
    let coverage = pnl_env["data"]["coverage"].clone();

    let payload = super::recon_fetch::fetch_payload(&state, tenant_id, &q, start, end).await?;
    let (
        candidates,
        recognised,
        paid_total,
        fulfillment,
        all_settlements,
        expense_rows,
        categories,
        consumptions,
        allocation_total,
        alloc_by_campaign,
        pmc_by_alloc,
        alloc_campaign,
        campaign_names,
        search_ids,
    ) = payload;

    // products aggregates
    let scoped = q.product_id.is_some()
        || q.variant_id.is_some()
        || q.category_id.is_some()
        || q.warehouse_id.is_some()
        || q.search.is_some();
    let product_candidates = segment_filter(recognised, q.customer_segment.as_deref(), start);
    let product_result = compute_product_pnl(
        &product_candidates,
        start,
        end,
        &Scope {
            product_id: q.product_id.clone(),
            variant_id: q.variant_id.clone(),
            category_id: q.category_id.clone(),
            warehouse_id: q.warehouse_id.clone(),
            product_ids: search_ids,
        },
    );
    let mut by_product: HashMap<String, Vec<_>> = HashMap::new();
    for v in &product_result.variants {
        by_product
            .entry(v.product_id.clone())
            .or_default()
            .push(v.clone());
    }

    // partition / double reversal / COD leak / warnings scan
    let (
        mut p_recognised,
        mut p_in_fulfilment,
        mut p_cancelled,
        mut p_returned_before,
        mut p_undated,
    ) = (0i64, 0i64, 0i64, 0i64, 0i64);
    let mut double_reversal: Vec<String> = Vec::new();
    let mut cod_leak: Vec<String> = Vec::new();
    let mut cod_settled: Vec<String> = Vec::new();
    let (mut partial_flagged, mut return_pending, mut unmapped, mut phone_less) =
        (0i64, 0i64, 0i64, 0i64);
    for o in &candidates {
        let group = recognition_group(&o.status_name);
        let rev = resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
        let ret = resolve_return(&o.timeline, rev.revenue_date_ms);
        if group == Some("never") {
            p_cancelled += 1;
        } else if rev.recognised {
            p_recognised += 1;
        } else if rev.undated_delivery {
            p_undated += 1;
        } else if ret.has_return {
            p_returned_before += 1;
        } else {
            p_in_fulfilment += 1;
        }
        let in_returns = rev.recognised
            && ret.reverses_revenue
            && ret.return_at_ms.is_some_and(|at| at >= start && at <= end);
        let was_returned = ret.reverses_revenue && ret.return_at_ms.is_some();
        let has_reversal_refund = o.refunds.iter().any(|r| {
            r.status == "completed" && rev.recognised && !was_returned && {
                let at = r.processed_at_ms.unwrap_or(r.created_at_ms);
                at >= start && at <= end
            }
        });
        if in_returns && has_reversal_refund {
            double_reversal.push(o.id.clone());
        }
        let settled = settle_order(o, all_settlements.get(&o.id));
        let carries = !settled["amountCollected"]["value"].is_null()
            || !settled["amountRetained"]["value"].is_null()
            || !settled["deliveryChargeRetained"]["value"].is_null()
            || !settled["fulfillmentMargin"]["value"].is_null();
        let backed =
            settled["collection"].as_str() != Some("online") && all_settlements.contains_key(&o.id);
        if settled["collection"].as_str() != Some("online") {
            if carries && !backed {
                cod_leak.push(o.id.clone());
            }
            if backed && carries {
                cod_settled.push(o.id.clone());
            }
        }
        if o.status_name == "Partial" && !resolve_partial(&o.status_name, &o.timeline).0 {
            partial_flagged += 1;
        }
        if o.status_name == "Return Pending" {
            return_pending += 1;
        }
        if o.customer_city.is_none() && o.customer_state.is_none() && o.customer_zip.is_none() {
            unmapped += 1;
        }
        if o.customer_id.is_none() && o.customer_phone.is_none() && o.guest_phone.is_none() {
            phone_less += 1;
        }
    }

    let expenses_total: Decimal = expense_rows
        .iter()
        .map(|e| {
            e["amount"]
                .as_str()
                .and_then(|s| s.parse::<Decimal>().ok())
                .unwrap_or_default()
                + e["tax"]
                    .as_str()
                    .and_then(|s| s.parse::<Decimal>().ok())
                    .unwrap_or_default()
        })
        .sum();
    // compensation overlap (UTC month of expenseDate)
    let mut auto_keys: HashSet<String> = HashSet::new();
    let mut manual: HashMap<String, Decimal> = HashMap::new();
    for e in &expense_rows {
        let slug = e["slug"].as_str().unwrap_or("");
        if slug != "salaries" && slug != "commissions" {
            continue;
        }
        let Some(at) = e["dateMs"].as_i64() else {
            continue;
        };
        let (y, m, _) = dhaka_date_parts(at + 6 * 3_600_000); // UTC parts
        let key = format!("{y}-{m:02}|{slug}");
        match e["sourceType"].as_str() {
            Some("payroll" | "commission" | "commission_v2") => {
                auto_keys.insert(key);
            }
            None => {
                *manual.entry(key).or_default() += e["amount"]
                    .as_str()
                    .and_then(|s| s.parse::<Decimal>().ok())
                    .unwrap_or_default();
            }
            _ => {}
        }
    }
    let (mut comp_months, mut comp_amount) = (0i64, Decimal::ZERO);
    for (key, amount) in &manual {
        if auto_keys.contains(key) {
            comp_months += 1;
            comp_amount += amount;
        }
    }
    comp_amount = comp_amount.round_dp(2);

    // marketing identity + R8
    let (mut all_time, mut dated_cost, mut undated_cost) =
        (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    #[derive(Default)]
    struct R8 {
        consumption: Decimal,
        product: Decimal,
        alloc_rows: i64,
        pmc_rows: i64,
    }
    let mut r8: HashMap<String, R8> = HashMap::new();
    let mut r8_order: Vec<String> = Vec::new();
    let mut null_campaign = Decimal::ZERO;
    for c in &consumptions {
        let amount: Decimal = c["cost"]
            .as_str()
            .and_then(|s| s.parse::<Decimal>().ok())
            .unwrap_or_default()
            * Decimal::from(c["rows"].as_i64().unwrap_or(1));
        all_time += amount;
        if c["dated"].as_bool() == Some(true) {
            dated_cost += amount;
        } else {
            undated_cost += amount;
        }
        match c["camp"].as_str() {
            None => null_campaign += amount,
            Some(camp) => {
                if !r8.contains_key(camp) {
                    r8_order.push(camp.to_string());
                }
                r8.entry(camp.to_string()).or_default().consumption += amount;
            }
        }
    }
    for (camp, rows) in &alloc_by_campaign {
        if let Some(camp) = camp {
            if !r8.contains_key(camp) {
                r8_order.push(camp.clone());
            }
            r8.entry(camp.clone()).or_default().alloc_rows += rows;
        }
    }
    for (alloc, total, rows) in &pmc_by_alloc {
        if let Some(camp) = alloc
            .as_ref()
            .and_then(|a| alloc_campaign.get(a).cloned().flatten())
        {
            if !r8.contains_key(&camp) {
                r8_order.push(camp.clone());
            }
            let e = r8.entry(camp).or_default();
            e.product += total;
            e.pmc_rows += rows;
        }
    }
    let overlap_keywords = [
        "marketing",
        "market",
        "advert",
        "ad",
        "ads",
        "promo",
        "facebook",
        "google",
        "meta",
        "tiktok",
        "boost",
    ];
    let has_keyword = |s: &str| {
        s.to_lowercase()
            .split(|c: char| !c.is_alphanumeric())
            .any(|w| overlap_keywords.contains(&w))
    };
    let overlap: Vec<String> = categories
        .iter()
        .filter(|(name, slug)| {
            name.as_deref().is_some_and(has_keyword) || slug.as_deref().is_some_and(has_keyword)
        })
        .filter_map(|(name, _)| name.clone())
        .collect();

    let ful_rows = fulfillment["rows"].as_array().cloned().unwrap_or_default();
    let online_rows: Vec<&Value> = ful_rows
        .iter()
        .filter(|r| r["collection"].as_str() == Some("online"))
        .collect();
    let revenue_leak = ful_rows.iter().any(|r| {
        r.as_object().is_some_and(|obj| {
            obj.keys().any(|k| {
                [
                    "grossSales",
                    "netSales",
                    "revenue",
                    "grossProfit",
                    "netProfit",
                ]
                .contains(&k.as_str())
            })
        })
    });

    let mut checks: Vec<Value> = Vec::new();
    // R1
    if scoped {
        checks.push(check("R1", "warn", json!("unscoped identity"), json!("scoped"),
            "a product line-scope (product/variant/category/warehouse/search) is active — the R1 identity holds on the unscoped scope only".to_string()));
    } else {
        let expected = ladder("netSales") + ladder("refundsReversal");
        let ok = eq(product_result.totals_net, expected);
        checks.push(check("R1", if ok { "pass" } else { "fail" },
            number(expected), number(product_result.totals_net),
            if ok {
                "product Net Sales sum to the ladder net on the pre-refund basis (refunds unallocated by design)".to_string()
            } else {
                "product/ladder drift: Σ product Net Sales differs from net + refundsReversal — recognition or discount logic diverged between the product and ladder paths".to_string()
            }));
    }
    // R2
    let bad_parents: Vec<String> = by_product
        .iter()
        .filter(|(_, children)| {
            let parent = roll_up_parent(children);
            let variant_sum: Decimal = children
                .iter()
                .map(|v| v.gross - v.discount - v.returns)
                .sum();
            !eq(parent.net, variant_sum)
        })
        .map(|(id, _)| id.clone())
        .collect();
    checks.push(check(
        "R2",
        if bad_parents.is_empty() {
            "pass"
        } else {
            "fail"
        },
        json!([]),
        json!(bad_parents),
        if bad_parents.is_empty() {
            "every parent foots to its variants (parent = Σ children, derived never stored)"
                .to_string()
        } else {
            format!(
                "parents not footing to variants: {}",
                bad_parents.join(", ")
            )
        },
    ));
    // R3
    let net =
        ladder("grossSales") - ladder("discounts") - ladder("returns") - ladder("refundsReversal");
    let gp = net - ladder("cogs");
    let cp = gp - ladder("fulfillmentCost") - ladder("paymentFees") - ladder("marketingCost");
    let tbc = cp + dec_of(&bridge["deliveryChargeRetained"]);
    let op = tbc - ladder("operatingExpenses");
    let r3_ok = eq(net, ladder("netSales"))
        && eq(gp, ladder("grossProfit"))
        && eq(cp, ladder("contributionProfit"))
        && eq(tbc, dec_of(&bridge["totalBusinessContribution"]))
        && eq(op, ladder("operatingProfit"))
        && eq(op, ladder("netProfit"));
    checks.push(check("R3", if r3_ok { "pass" } else { "fail" },
        number(ladder("netProfit")), number(op),
        if r3_ok {
            "ladder foots independently to Net Profit".to_string()
        } else {
            "ladder drift: recomputed Net Profit differs — metric-contract formulas changed without updating the service".to_string()
        }));
    // R4
    checks.push(check(
        "R4",
        if eq(expenses_total, ladder("operatingExpenses")) {
            "pass"
        } else {
            "fail"
        },
        number(ladder("operatingExpenses")),
        number(expenses_total),
        "operating expenses must tie to the Expense table sum by expenseDate".to_string(),
    ));
    // R5
    let cash_collected = dec_of(&pnl_env["data"]["lenses"]["cashCollected"]["value"]);
    checks.push(check(
        "R5",
        if eq(paid_total, cash_collected) {
            "pass"
        } else {
            "fail"
        },
        number(cash_collected),
        number(paid_total),
        "L3 cash is the PAID payment sum by createdAt — independent re-aggregation must agree"
            .to_string(),
    ));
    // R6
    let parts = p_recognised + p_in_fulfilment + p_cancelled + p_returned_before + p_undated;
    checks.push(check("R6",
        if candidates.len() as i64 == parts { "pass" } else { "fail" },
        json!(candidates.len()), json!(parts),
        "booked == recognised + in-fulfilment + cancelled + returned-before-delivery + undatedDeliveries".to_string()));
    // R7
    let pnl_marketing = ladder("marketingCost");
    if eq(pnl_marketing, allocation_total) {
        checks.push(check("R7", "pass", number(pnl_marketing), number(allocation_total),
            "spend-date P&L and attribution allocations agree this period (agreement is coincidental — the bases differ by design)".to_string()));
    } else {
        let delta = pnl_marketing - allocation_total;
        checks.push(check("R7", "warn", number(pnl_marketing), number(allocation_total),
            format!(
                "Δ ৳{:.2} (P&L ৳{:.2} vs allocations ৳{:.2}): P&L is Σ consumptions by spendDate while allocations are Σ MarketingCostAllocation by calculatedAt — different bases by design (§8.13). Undated consumptions sit in P&L coverage but never in the period total, and spend without same-day attributed orders never allocates.",
                delta, pnl_marketing, allocation_total
            )));
    }
    // R8
    let mut r8_bad: Vec<String> = Vec::new();
    for camp in &r8_order {
        let e = &r8[camp];
        let tolerance =
            Decimal::new(5, 3) * Decimal::from(e.alloc_rows + e.pmc_rows) + Decimal::new(5, 3);
        if (e.consumption - e.product).abs() > tolerance {
            r8_bad.push(format!(
                "{} ({}): consumption ৳{:.2} vs attributed ৳{:.2}",
                campaign_names
                    .get(camp)
                    .cloned()
                    .unwrap_or_else(|| camp.clone()),
                camp,
                e.consumption,
                e.product
            ));
        }
    }
    if null_campaign > Decimal::new(5, 3) {
        r8_bad.push(format!(
            "consumptions with no campaign: ৳{:.2} (no campaign identity to match)",
            null_campaign
        ));
    }
    checks.push(check("R8", if r8_bad.is_empty() { "pass" } else { "fail" },
        json!(r8_order.iter().map(|c| number(r8[c].consumption)).collect::<Vec<_>>()),
        json!(r8_order.iter().map(|c| number(r8[c].product)).collect::<Vec<_>>()),
        if r8_bad.is_empty() {
            "every campaign foots all-time: attributed product cost ties to FIFO consumption cost within rounding dust".to_string()
        } else {
            format!("campaigns not footing to consumptions: {}", r8_bad.join("; "))
        }));
    // R9/R10
    let online_refunded: Decimal = online_rows
        .iter()
        .map(|r| dec_of(&r["amountRefunded"]["value"]))
        .sum();
    let online_retained: Decimal = online_rows
        .iter()
        .map(|r| dec_of(&r["amountRetained"]["value"]))
        .sum();
    let collected = dec_of(&fulfillment["totals"]["collected"]);
    checks.push(check(
        "R9",
        if eq(collected - online_refunded, online_retained) {
            "pass"
        } else {
            "fail"
        },
        number(online_retained),
        number(collected - online_refunded),
        "online settlement identity over PAID payments and completed refunds".to_string(),
    ));
    let online_courier: Decimal = online_rows
        .iter()
        .map(|r| dec_of(&r["courierCost"]["value"]))
        .sum();
    let ful_margin = dec_of(&fulfillment["totals"]["fulfillmentMargin"]);
    let ful_dcr = dec_of(&fulfillment["totals"]["deliveryChargeRetained"]);
    checks.push(check(
        "R10",
        if eq(ful_margin, ful_dcr - online_courier) {
            "pass"
        } else {
            "fail"
        },
        number(ful_margin),
        number(ful_dcr - online_courier),
        "online fulfillment identity".to_string(),
    ));
    // R11/R12
    checks.push(check(
        "R11",
        if revenue_leak { "fail" } else { "pass" },
        json!(0),
        json!(if revenue_leak { 1 } else { 0 }),
        "settlement money must never appear in Gross/Net Sales or any profit line".to_string(),
    ));
    checks.push(check(
        "R12",
        if double_reversal.is_empty() {
            "pass"
        } else {
            "fail"
        },
        json!([]),
        json!(double_reversal),
        "an order contributes to Returns xor Refunds-reversal, never both".to_string(),
    ));
    // R14/R15/R16
    checks.push(check(
        "R14",
        if eq(
            dec_of(&bridge["totalBusinessContribution"]),
            dec_of(&bridge["contributionProfit"]) + dec_of(&bridge["deliveryChargeRetained"]),
        ) {
            "pass"
        } else {
            "fail"
        },
        bridge["totalBusinessContribution"].clone(),
        number(dec_of(&bridge["contributionProfit"]) + dec_of(&bridge["deliveryChargeRetained"])),
        "single-count bridge (D12)".to_string(),
    ));
    let operands = bridge["operands"].clone();
    let r15_ok = operands == json!(["contributionProfit", "deliveryChargeRetained"]);
    checks.push(check("R15", if r15_ok { "pass" } else { "fail" },
        json!(["contributionProfit", "deliveryChargeRetained"]), operands,
        "CP + Fulfillment Margin would subtract courierCost twice — structurally impossible: operands are fixed".to_string()));
    let ledger_net =
        ladder("grossSales") - ladder("discounts") - ladder("returns") - ladder("refundsReversal")
            + dec_of(&bridge["deliveryChargeRetained"])
            - ladder("cogs")
            - ladder("fulfillmentCost")
            - ladder("paymentFees")
            - ladder("marketingCost")
            - ladder("operatingExpenses");
    checks.push(check(
        "R16",
        if eq(ledger_net, dec_of(&bridge["netProfit"])) {
            "pass"
        } else {
            "fail"
        },
        bridge["netProfit"].clone(),
        number(ledger_net),
        "every §2.11 component appears exactly once and the ledger foots to Net Profit".to_string(),
    ));
    // R17
    let r17_ok =
        eq(all_time, dated_cost + undated_cost) && pnl_marketing <= dated_cost + Decimal::new(5, 3);
    checks.push(check("R17", if r17_ok { "pass" } else { "fail" },
        number(all_time), number(dated_cost + undated_cost),
        "Σ all == Σ dated + Σ undated and no period total contains undated cost (allocatedAt never a date)".to_string()));
    // R18
    checks.push(check("R18", if cod_leak.is_empty() { "pass" } else { "fail" },
        json!({"settledWithFigures": cod_settled.len()}), json!(cod_leak),
        "A COD order may carry collection/retained/DCR/margin figures ONLY when backed by a finalized courier settlement row; otherwise they stay unavailable (D11, settlement §17)".to_string()));
    // R13 deferred
    checks.push(check("R13", "warn", json!("implemented"), json!("deferred"),
        "deferred: accounting.profitAndLoss is keyed by financial periodId with no range mapping; the F1 delta (orders never post journals) is expected by construction and reported with cause".to_string()));
    let warnings = super::recon_checks::warnings(&super::recon_checks::WarningsInput {
        coverage: &coverage,
        undated_deliveries: pnl_env["data"]["strip"]["undatedDeliveries"]
            .as_i64()
            .unwrap_or(0),
        partial_flagged,
        return_pending,
        unmapped,
        overlap: &overlap,
        pnl_marketing,
        phone_less,
        fulfillment: &fulfillment,
        comp_months,
        comp_amount,
    });
    for (id, count, detail) in warnings {
        checks.push(check(
            id,
            if count > 0 { "warn" } else { "pass" },
            json!(0),
            json!(count),
            detail,
        ));
    }
    let summary = json!({
        "pass": checks.iter().filter(|c| c["status"] == "pass").count(),
        "warn": checks.iter().filter(|c| c["status"] == "warn").count(),
        "fail": checks.iter().filter(|c| c["status"] == "fail").count(),
    });
    let meta = build_meta(
        &ctx,
        &q,
        pnl_env["meta"]["costCoverage"].clone(),
        pnl_env["meta"]["ladderState"].as_str().unwrap_or("actual"),
        pnl_env["meta"]["thresholds"].clone(),
        "reconciliation over the pnl + fulfillment scope",
    );
    respond(json!({"checks": checks, "summary": summary}), meta)
}
