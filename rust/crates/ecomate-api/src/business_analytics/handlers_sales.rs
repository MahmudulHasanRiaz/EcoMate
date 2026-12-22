//! Sales endpoints. Node: `analytics-sales.service.ts`
//! fetchContext (ALL filtered orders, no date bound) + computeFunnel/
//! computePipeline/computePaymentBreakdown/computeCancellations/
//! computeReturnBreakdown/computeRefundClasses/computeReturnLoss/
//! computeRefundLeakage/computeDeliveryCoverage + settlement table.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::iso_string;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::HashMap;

use super::cohort::{
    CashPayment, CohortMode, OrderRow, fetch_cash, fetch_orders, load_settlements,
};
use super::context::{
    bucket_edges, build_meta, fitting_granularity, granularity_name, granularity_of, kpi_no_data,
    kpi_ok_date_basis, kpi_zero, number, resolve,
};
use super::dto::{FilterQuery, HandlerResult, pagination, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::handlers_fulfillment::{compute_fulfillment, settle_order};
use super::metric::resolve_revenue_event;
use super::pnl::{compute_pnl, segment_filter};
use super::sales_compute::{
    cancellations, compute_funnel, compute_pipeline, delivery_coverage, payment_breakdown,
    refund_classes, refund_leakage, return_breakdown, return_loss,
};
use crate::tenant_middleware::TenantContext;

/// fetchContext: ALL filtered orders + cash, segment post-filter.
async fn fetch_context(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    q: &FilterQuery,
    start: i64,
    end: i64,
) -> Result<(Vec<OrderRow>, Vec<CashPayment>), super::dto::ApiError> {
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            let orders = fetch_orders(conn, tenant_id, &q, CohortMode::All, start, end).await?;
            let orders = segment_filter(orders, q.customer_segment.as_deref(), start);
            let cash = fetch_cash(conn, tenant_id, &q, start, end).await?;
            Ok::<_, super::dto::ApiError>((orders, cash))
        })
    })
    .await
}

/// Fulfillment payload over the recognised cohort of `orders`
/// (shared-rows path of getFulfillment).
async fn fulfillment_payload(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    orders: &[OrderRow],
    start: i64,
    end: i64,
) -> Result<Value, super::dto::ApiError> {
    let cohort: Vec<OrderRow> = orders
        .iter()
        .filter(|o| {
            let rev =
                resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
            rev.recognised
                && rev
                    .revenue_date_ms
                    .is_some_and(|at| at >= start && at <= end)
        })
        .cloned()
        .collect();
    let cod_orders: Vec<OrderRow> = cohort
        .iter()
        .filter(|o| o.payment_option_type.as_deref() == Some("CASH_ON_DELIVERY"))
        .cloned()
        .collect();
    let settlements = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { load_settlements(conn, tenant_id, &cod_orders).await })
    })
    .await?;
    let rows: Vec<Value> = cohort
        .iter()
        .map(|o| settle_order(o, settlements.get(&o.id)))
        .collect();
    Ok(compute_fulfillment(&rows))
}

/// GET /api/business-analytics/sales/summary
pub async fn sales_summary(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let (orders, cash) = fetch_context(&state, tenant_id, &q, start, end).await?;
    let booked: Vec<(i64, Decimal)> = orders.iter().map(|o| (o.created_at_ms, o.total)).collect();
    let pnl = compute_pnl(
        &orders,
        &booked,
        &cash,
        &[],
        &[],
        &HashMap::new(),
        start,
        end,
    );
    let booked_in: Vec<&OrderRow> = orders
        .iter()
        .filter(|o| o.created_at_ms >= start && o.created_at_ms <= end)
        .collect();
    let booked_amount: Decimal = booked_in.iter().map(|o| o.total).sum();
    let cash_amount: Decimal = cash
        .iter()
        .filter(|p| p.status == "PAID" && p.created_at_ms >= start && p.created_at_ms <= end)
        .map(|p| p.amount)
        .sum();
    let units: i64 = orders
        .iter()
        .filter(|o| {
            let rev =
                resolve_revenue_event(&o.timeline, o.dispatch_delivered_at_ms, &o.status_name);
            rev.recognised
                && rev
                    .revenue_date_ms
                    .is_some_and(|at| at >= start && at <= end)
        })
        .map(|o| o.items.iter().map(|i| i.quantity).sum::<i64>())
        .sum();
    let empty = pnl.recognised_orders == 0;
    let requested = q
        .granularity
        .as_deref()
        .map_or(ctx.range.granularity, granularity_of);
    let effective = fitting_granularity(start, end, requested);
    let edges = bucket_edges(start, end, effective);
    let booked_trend: Vec<Value> = edges
        .iter()
        .map(|e| {
            let rows: Vec<_> = orders
                .iter()
                .filter(|o| o.created_at_ms >= e.start_ms && o.created_at_ms <= e.end_ms)
                .collect();
            json!({"bucketStart": iso_string(e.start_ms), "label": e.label,
                "amount": number(rows.iter().map(|o| o.total).sum::<Decimal>()),
                "orders": rows.len()})
        })
        .collect();
    let recognised_trend: Vec<Value> = edges
        .iter()
        .map(|e| {
            let r = compute_pnl(
                &orders,
                &[],
                &[],
                &[],
                &[],
                &HashMap::new(),
                e.start_ms,
                e.end_ms,
            );
            json!({"bucketStart": iso_string(e.start_ms), "label": e.label,
                "amount": number(r.net_sales), "orders": r.recognised_orders})
        })
        .collect();
    let cash_trend: Vec<Value> = edges
        .iter()
        .map(|e| {
            let rows: Vec<_> = cash
                .iter()
                .filter(|p| {
                    p.status == "PAID"
                        && p.created_at_ms >= e.start_ms
                        && p.created_at_ms <= e.end_ms
                })
                .collect();
            json!({"bucketStart": iso_string(e.start_ms), "label": e.label,
                "amount": number(rows.iter().map(|p| p.amount).sum::<Decimal>()),
                "orders": rows.len()})
        })
        .collect();
    let fulfillment = fulfillment_payload(&state, tenant_id, &orders, start, end).await?;
    let coverage = delivery_coverage(&orders);
    let data = json!({
        "lenses": {
            "booked": kpi_ok_date_basis(number(pnl.lenses_booked), "Order.createdAt — intake only, never in the ladder"),
            "recognised": if empty { kpi_no_data("no recognised orders in range") }
                else { kpi_ok_date_basis(number(pnl.net_sales), "Delivered transition — the P&L basis") },
            "cashCollected": kpi_ok_date_basis(number(pnl.lenses_cash), "Payment.createdAt (PAID only)"),
        },
        "strip": pnl.strip,
        "orderMetrics": {
            "bookedOrders": if !booked_in.is_empty() {
                kpi_ok_date_basis(json!(booked_in.len()), "Order.createdAt")
            } else { kpi_zero("no orders booked in range") },
            "bookedValue": kpi_ok_date_basis(number(booked_amount), "Order.createdAt — Σ Order.total, intake only"),
            "recognisedOrders": if empty { kpi_no_data("no recognised orders in range") }
                else { kpi_ok_date_basis(json!(pnl.recognised_orders), "Delivered transition") },
            "recognisedValue": if empty { kpi_no_data("no recognised orders in range") }
                else { kpi_ok_date_basis(number(pnl.net_sales), "Delivered transition — Net Sales basis") },
            "aovRecognised": if pnl.recognised_orders > 0 {
                kpi_ok_date_basis(
                    number(pnl.net_sales / Decimal::from(pnl.recognised_orders)),
                    "recognised value ÷ recognised orders",
                )
            } else { kpi_no_data("no recognised orders in range") },
            "unitsRecognised": if empty { kpi_no_data("no recognised orders in range") }
                else { kpi_ok_date_basis(json!(units), "Σ quantity over the Delivered cohort") },
            "cashCollected": kpi_ok_date_basis(number(cash_amount), "Payment.createdAt (PAID only)"),
        },
        "funnel": compute_funnel(&orders, start, end),
        "pipeline": compute_pipeline(&orders),
        "paymentBreakdown": payment_breakdown(&orders, start, end),
        "cancellations": cancellations(&orders, start, end),
        "returns": return_breakdown(&orders, start, end, pnl.recognised_orders),
        "refunds": refund_classes(&orders, start, end),
        "trends": {
            "requestedGranularity": granularity_name(requested),
            "granularity": granularity_name(effective),
            "booked": booked_trend,
            "recognised": recognised_trend,
            "cash": cash_trend,
        },
        "economics": {
            "fulfillment": {
                "totals": fulfillment["totals"],
                "coverage": fulfillment["coverage"],
                "gapBanner": fulfillment["gapBanner"],
                "panelNote": fulfillment["panelNote"],
            },
            "returnLoss": return_loss(&orders, start, end),
            "refundLeakage": refund_leakage(&orders, start, end),
            "coverage": coverage,
        },
    });
    let unavailable = coverage["collectionUnavailableOrders"]
        .as_i64()
        .unwrap_or(0);
    let meta = build_meta(
        &ctx,
        &q,
        json!({"delivery": coverage}),
        if unavailable > 0 {
            "unavailable"
        } else {
            "actual"
        },
        json!({"trendBucketCap": 366}),
        "L1 booked: Order.createdAt · L2 recognised: Delivered transition (dispatch fallback) · L3 cash: Payment.createdAt · returns: return transition · refunds: processedAt ?? createdAt · pipeline: current status, undated-inclusive",
    );
    respond(data, meta)
}

/// GET /api/business-analytics/sales/funnel
pub async fn sales_funnel(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (orders, _) =
        fetch_context(&state, tenant_id, &q, ctx.range.start_ms, ctx.range.end_ms).await?;
    let data = json!({"stages": compute_funnel(&orders, ctx.range.start_ms, ctx.range.end_ms)});
    let meta = build_meta(
        &ctx,
        &q,
        json!({}),
        "actual",
        json!({}),
        "intake cohort (Order.createdAt in range); stage reach via timeline transition or later status",
    );
    respond(data, meta)
}

/// GET /api/business-analytics/sales/pipeline
pub async fn sales_pipeline(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (orders, _) =
        fetch_context(&state, tenant_id, &q, ctx.range.start_ms, ctx.range.end_ms).await?;
    let meta = build_meta(
        &ctx,
        &q,
        json!({}),
        "actual",
        json!({}),
        "current status snapshot — pipeline values are never revenue",
    );
    respond(compute_pipeline(&orders), meta)
}

/// GET /api/business-analytics/sales/settlement
pub async fn sales_settlement(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let (page, page_size) = pagination(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let (orders, _) = fetch_context(&state, tenant_id, &q, start, end).await?;
    // Node toSettlementTableRow: settleOrder with the UNAVAILABLE
    // source always (no finalized-settlement lookup on this table).
    let mut rows: Vec<(i64, Value)> = orders
        .iter()
        .map(|o| {
            let mut row = settle_order(o, None);
            let disclosure = row["deliveryChargeRetained"]["reason"]
                .as_str()
                .or_else(|| row["amountCollected"]["reason"].as_str())
                .or_else(|| row["fulfillmentMargin"]["reason"].as_str())
                .map(str::to_string);
            row["displayId"] = json!(o.display_id);
            row["status"] = json!(o.status_name);
            row["createdAt"] = json!(iso_string(o.created_at_ms));
            row["disclosure"] = json!(disclosure);
            (o.created_at_ms, row)
        })
        .collect();
    rows.sort_by_key(|a| std::cmp::Reverse(a.0));
    let total = rows.len() as i64;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let safe_page = page.min(total_pages);
    let slice_start = ((safe_page - 1) * page_size) as usize;
    let page_rows: Vec<Value> = rows
        .into_iter()
        .skip(slice_start)
        .take(page_size as usize)
        .map(|(_, v)| v)
        .collect();
    let coverage = delivery_coverage(&orders);
    let fulfillment = fulfillment_payload(&state, tenant_id, &orders, start, end).await?;
    let data = json!({
        "rows": page_rows,
        "total": total,
        "page": safe_page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "coverage": coverage,
        "gapBanner": fulfillment["gapBanner"],
        "panelNote": fulfillment["panelNote"],
    });
    let unavailable = coverage["collectionUnavailableOrders"]
        .as_i64()
        .unwrap_or(0);
    let meta = build_meta(
        &ctx,
        &q,
        json!({"delivery": coverage}),
        if unavailable > 0 {
            "unavailable"
        } else {
            "actual"
        },
        json!({}),
        "per-order settlement over all filtered orders (recognised or not); collection online = Payment.createdAt-confirmed, COD = unavailable (D11)",
    );
    respond(data, meta)
}
