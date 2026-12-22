//! P&L / lenses / expenses-summary handlers. Node:
//! `analytics-pnl.service.ts` buildReport + `analytics-expenses.
//! service.ts` getSummary (denominator from the same ladder).
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::json;
use uuid::Uuid;

use super::cohort::{
    CohortMode, fetch_booked, fetch_cash, fetch_consumptions, fetch_orders, load_settlements,
};
use super::context::{
    Ctx, build_meta, kpi_no_data, kpi_ok_date_basis, kpi_unavailable, kpi_zero, number, resolve,
};
use super::dto::{ApiError, FilterQuery, HandlerResult, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, tenant_uuid};
use super::handlers_expenses::{EXPENSE_DATE_BASIS, classify_kind, summarise_expenses};
use super::metric::collection_kind;
use super::pnl::{PnlResult, compute_pnl, envelop, segment_filter};
use super::repo_expenses::expense_rows;
use crate::tenant_middleware::TenantContext;

/// Full buildReport: cohort + booked + cash + consumptions +
/// expenses + settlements -> computePnl. One read tx snapshot.
pub async fn build_pnl(
    state: &BusinessAnalyticsState,
    tenant_id: Uuid,
    q: &FilterQuery,
    ctx: &Ctx,
) -> Result<PnlResult, ApiError> {
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            let orders =
                fetch_orders(conn, tenant_id, &q, CohortMode::RecognisedStrip, start, end).await?;
            let orders = segment_filter(orders, q.customer_segment.as_deref(), start);
            let booked = fetch_booked(conn, tenant_id, &q, start, end).await?;
            let cash = fetch_cash(conn, tenant_id, &q, start, end).await?;
            let consumptions = fetch_consumptions(conn, tenant_id, start, end).await?;
            let bare = FilterQuery::default();
            let expense = expense_rows(conn, tenant_id, &bare, start, end).await?;
            let cod_orders: Vec<_> = orders
                .iter()
                .filter(|o| collection_kind(o.payment_option_type.as_deref()) != "online")
                .cloned()
                .collect();
            let settlements = load_settlements(conn, tenant_id, &cod_orders).await?;
            let expenses: Vec<(Decimal, Decimal, i64)> = expense
                .iter()
                .map(|e| (e.amount, e.tax_amount, e.expense_date_ms))
                .collect();
            Ok::<_, ApiError>(compute_pnl(
                &orders,
                &booked,
                &cash,
                &consumptions,
                &expenses,
                &settlements,
                start,
                end,
            ))
        })
    })
    .await
}

/// GET /api/business-analytics/pnl
pub async fn pnl(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let result = build_pnl(&state, tenant_id, &q, &ctx).await?;
    Ok(axum::Json(envelop(&result, &ctx, &q)))
}

/// GET /api/business-analytics/lenses
pub async fn lenses(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let result = build_pnl(&state, tenant_id, &q, &ctx).await?;
    let full = envelop(&result, &ctx, &q);
    Ok(axum::Json(json!({
        "data": {
            "lenses": full["data"]["lenses"],
            "strip": full["data"]["strip"],
        },
        "meta": full["meta"],
    })))
}

const EXPENSE_KIND_NOTE: &str = "Fixed / Variable / Unclassified comes from the staff-classified ExpenseCategory.expenseKind (default unclassified) — never inferred. Unknown values fold to unclassified.";
const BUDGET_VS_ACTUAL_REASON: &str =
    "No budget model exists — Budget vs Actual is unavailable for every period, never zero.";
const REVENUE_DATE_BASIS: &str = "Delivered transition — the P&L basis (recognised Net Sales + recognised orders reused from the P2 ladder, never recomputed). Order dimensions in the filter shape the revenue denominator; expense lines stay company-wide by expenseDate.";

/// GET /api/business-analytics/expenses/summary
pub async fn expenses_summary(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    if let Some(k) = &q.expense_kind
        && !["fixed", "variable", "unclassified"].contains(&k.as_str())
    {
        return Err(ApiError::bad(
            "expenseKind must be one of the following values: fixed, variable, unclassified",
        ));
    }
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let (prev_start, prev_end) = (ctx.range.prev_start_ms, ctx.range.prev_end_ms);
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move { expense_rows(conn, tenant_id, &q, prev_start, end).await })
    })
    .await?;
    let pnl_result = build_pnl(&state, tenant_id, &q, &ctx).await?;
    let summary = summarise_expenses(&rows, start, end);
    let prev = summarise_expenses(&rows, prev_start, prev_end);
    let net_sales = pnl_result.net_sales;
    let recognised_orders = pnl_result.recognised_orders;
    let revenue_pct = if net_sales > Decimal::ZERO {
        Some(summary.total / net_sales)
    } else {
        None
    };
    let per_order = if recognised_orders > 0 {
        Some(summary.total / Decimal::from(recognised_orders))
    } else {
        None
    };
    let empty = summary.total.is_zero() && rows.is_empty();
    let money = |v: Decimal| {
        if empty {
            kpi_no_data("no expenses in range")
        } else if v.is_zero() {
            kpi_zero("measured zero — expenses net to ৳0")
        } else {
            kpi_ok_date_basis(number(v), EXPENSE_DATE_BASIS)
        }
    };
    let delta = summary.total - prev.total;
    let delta_pct = if prev.total.is_zero() {
        serde_json::Value::Null
    } else {
        number(delta / prev.total.abs() * Decimal::from(100))
    };
    let data = json!({
        "periodDays": ctx.range.period_days,
        "total": money(summary.total),
        "byKind": {
            "fixed": money(summary.fixed),
            "variable": money(summary.variable),
            "unclassified": money(summary.unclassified),
        },
        "kindNote": EXPENSE_KIND_NOTE,
        "expenseRevenue": match revenue_pct {
            Some(v) => kpi_ok_date_basis(
                number(v),
                &format!("expenses by {EXPENSE_DATE_BASIS} ÷ recognised Net Sales ({REVENUE_DATE_BASIS})"),
            ),
            None => kpi_unavailable(
                "Net Sales ≤ 0 (or missing) in range — expense/revenue withheld, never zero-filled",
            ),
        },
        "perOrder": match per_order {
            Some(v) => kpi_ok_date_basis(
                number(v),
                &format!("expenses by {EXPENSE_DATE_BASIS} ÷ recognised orders ({REVENUE_DATE_BASIS})"),
            ),
            None => kpi_unavailable(
                "no recognised orders in range — expense per order withheld, never zero-filled",
            ),
        },
        "revenue": {
            "netSales": number(net_sales),
            "recognisedOrders": recognised_orders,
            "dateBasis": REVENUE_DATE_BASIS,
        },
        "growth": {
            "prevTotal": number(prev.total),
            "delta": number(delta),
            "deltaPct": delta_pct,
            "comparison": {
                "prevStart": ecomate_domain::analytics::iso_string(prev_start),
                "prevEnd": ecomate_domain::analytics::iso_string(prev_end),
            },
        },
        "budgetVsActual": kpi_unavailable(BUDGET_VS_ACTUAL_REASON),
        "dateBasis": EXPENSE_DATE_BASIS,
    });
    let _ = classify_kind; // kind split inside summarise_expenses
    let meta = build_meta(
        &ctx,
        &q,
        json!({"expenses": {
            "total": number(summary.total),
            "categories": summary.by_category.len(),
            "recognisedOrders": recognised_orders,
        }}),
        "actual",
        json!({"budgetVsActual": "unavailable", "trendBucketCap": 366}),
        &format!("{EXPENSE_DATE_BASIS} · revenue {REVENUE_DATE_BASIS}"),
    );
    Ok(axum::Json(json!({"data": data, "meta": meta})))
}
