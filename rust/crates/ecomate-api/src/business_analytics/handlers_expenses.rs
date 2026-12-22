//! Expenses endpoints. Node: `analytics-expenses.service.ts`
//! getTrend/getCategories/getExpenses (+ summariseExpenses from
//! analytics-pnl.service.ts). getSummary waits on the pnl
//! denominator (netSales/recognisedOrders) — honest 501 until then.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::iso_string;
use rust_decimal::Decimal;
use serde_json::json;
use std::collections::HashMap;

use super::context::{
    bucket_edges, build_meta, fitting_granularity, granularity_name, granularity_of, number,
    resolve,
};
use super::dto::{ApiError, FilterQuery, HandlerResult, pagination, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::repo_expenses::{ExpenseRow, expense_categories, expense_list, expense_rows};
use crate::tenant_middleware::TenantContext;

pub const EXPENSE_DATE_BASIS: &str =
    "Σ Expense.amount + taxAmount by Expense.expenseDate (Dhaka day-inclusive)";
const REVENUE_DATE_BASIS: &str = "Delivered transition — the P&L basis (recognised Net Sales + recognised orders reused from the P2 ladder, never recomputed). Order dimensions in the filter shape the revenue denominator; expense lines stay company-wide by expenseDate.";
pub const EXPENSES_TREND_BUCKET_CAP: i64 = 366;

pub fn classify_kind(kind: &str) -> &'static str {
    match kind {
        "fixed" => "fixed",
        "variable" => "variable",
        _ => "unclassified",
    }
}

pub struct ExpenseSummary {
    pub total: Decimal,
    pub by_category: Vec<(String, String, String, Decimal)>,
    pub fixed: Decimal,
    pub variable: Decimal,
    pub unclassified: Decimal,
}

/// Node `summariseExpenses`: amount+tax in range, by category + kind.
pub fn summarise_expenses(rows: &[ExpenseRow], start_ms: i64, end_ms: i64) -> ExpenseSummary {
    let mut total = Decimal::ZERO;
    let (mut fixed, mut variable, mut unclassified) = (Decimal::ZERO, Decimal::ZERO, Decimal::ZERO);
    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, (String, String, Decimal)> = HashMap::new();
    for row in rows {
        if row.expense_date_ms < start_ms || row.expense_date_ms > end_ms {
            continue;
        }
        let amount = row.amount + row.tax_amount;
        total += amount;
        match classify_kind(&row.expense_kind) {
            "fixed" => fixed += amount,
            "variable" => variable += amount,
            _ => unclassified += amount,
        }
        let entry = by_id.entry(row.category_id.clone()).or_insert_with(|| {
            order.push(row.category_id.clone());
            (
                row.category_name.clone(),
                row.expense_kind.clone(),
                Decimal::ZERO,
            )
        });
        entry.2 += amount;
    }
    ExpenseSummary {
        total,
        by_category: order
            .into_iter()
            .map(|id| {
                let (name, kind, total) = by_id.remove(&id).unwrap_or_default();
                (id, name, kind, total)
            })
            .collect(),
        fixed,
        variable,
        unclassified,
    }
}

fn validate_expenses(q: &FilterQuery) -> Result<(), ApiError> {
    validate(q)?;
    reject_p8(q)?;
    if let Some(k) = &q.expense_kind
        && !["fixed", "variable", "unclassified"].contains(&k.as_str())
    {
        return Err(ApiError::bad(
            "expenseKind must be one of the following values: fixed, variable, unclassified",
        ));
    }
    if let Some(s) = &q.sort
        && !["total", "name", "expenseDate"].contains(&s.as_str())
    {
        return Err(ApiError::bad(
            "sort must be one of the following values: total, name, expenseDate",
        ));
    }
    if let Some(d) = &q.dir
        && !["asc", "desc"].contains(&d.as_str())
    {
        return Err(ApiError::bad(
            "dir must be one of the following values: asc, desc",
        ));
    }
    Ok(())
}

fn meta(
    ctx: &super::context::Ctx,
    q: &FilterQuery,
    coverage: serde_json::Value,
) -> serde_json::Value {
    build_meta(
        ctx,
        q,
        json!({"expenses": coverage}),
        "actual",
        json!({
            "budgetVsActual": "unavailable",
            "trendBucketCap": EXPENSES_TREND_BUCKET_CAP,
        }),
        &format!("{EXPENSE_DATE_BASIS} · revenue {REVENUE_DATE_BASIS}"),
    )
}

/// GET /api/business-analytics/expenses/trend
pub async fn expenses_trend(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_expenses(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let requested = q
        .granularity
        .as_deref()
        .map_or(ctx.range.granularity, granularity_of);
    let effective = fitting_granularity(ctx.range.start_ms, ctx.range.end_ms, requested);
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            expense_rows(conn, tenant_id, &q, ctx.range.start_ms, ctx.range.end_ms).await
        })
    })
    .await?;
    let edges = bucket_edges(ctx.range.start_ms, ctx.range.end_ms, effective);
    let points: Vec<_> = edges
        .iter()
        .map(|edge| {
            let mut amount = Decimal::ZERO;
            let mut count = 0i64;
            for r in &rows {
                if r.expense_date_ms >= edge.start_ms && r.expense_date_ms <= edge.end_ms {
                    amount += r.amount + r.tax_amount;
                    count += 1;
                }
            }
            json!({
                "bucketStart": iso_string(edge.start_ms),
                "label": edge.label,
                "amount": number(amount),
                "expenses": count,
            })
        })
        .collect();
    let data = json!({
        "periodDays": ctx.range.period_days,
        "requestedGranularity": granularity_name(requested),
        "granularity": granularity_name(effective),
        "points": points,
        "dateBasis": EXPENSE_DATE_BASIS,
    });
    respond(data, meta(&ctx, &q, json!({"expenses": rows.len()})))
}

/// GET /api/business-analytics/expenses/categories
pub async fn expenses_categories(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_expenses(&q)?;
    let (page, page_size) = pagination(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (categories, rows) = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            let categories = expense_categories(conn, tenant_id, &q).await?;
            let rows =
                expense_rows(conn, tenant_id, &q, ctx.range.start_ms, ctx.range.end_ms).await?;
            Ok::<_, ApiError>((categories, rows))
        })
    })
    .await?;
    let summary = summarise_expenses(&rows, ctx.range.start_ms, ctx.range.end_ms);
    let mut counts: HashMap<&str, i64> = HashMap::new();
    for r in &rows {
        *counts.entry(r.category_id.as_str()).or_default() += 1;
    }
    let agg: HashMap<&str, Decimal> = summary
        .by_category
        .iter()
        .map(|(id, _, _, total)| (id.as_str(), *total))
        .collect();
    let mut table: Vec<(String, String, &'static str, Decimal, i64)> = categories
        .iter()
        .map(|c| {
            (
                c.id.clone(),
                c.name.clone(),
                classify_kind(&c.expense_kind),
                agg.get(c.id.as_str()).copied().unwrap_or_default(),
                counts.get(c.id.as_str()).copied().unwrap_or(0),
            )
        })
        .collect();
    for (id, name, kind, total) in &summary.by_category {
        if !table.iter().any(|t| &t.0 == id) {
            table.push((
                id.clone(),
                name.clone(),
                classify_kind(kind),
                *total,
                counts.get(id.as_str()).copied().unwrap_or(0),
            ));
        }
    }
    let sort = q.sort.as_deref().unwrap_or("total");
    let dir: i32 = if q.dir.as_deref() == Some("asc") {
        1
    } else {
        -1
    };
    table.sort_by(|a, b| {
        let ord = if sort == "name" {
            a.1.cmp(&b.1)
        } else {
            a.3.cmp(&b.3)
        };
        if dir == 1 { ord } else { ord.reverse() }
    });
    let total = table.len() as i64;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let start = ((page - 1) * page_size) as usize;
    let page_rows: Vec<_> = table
        .iter()
        .skip(start)
        .take(page_size as usize)
        .map(|(id, name, kind, total, expenses)| {
            json!({
                "categoryId": id,
                "name": name,
                "expenseKind": kind,
                "total": number(*total),
                "expenses": expenses,
            })
        })
        .collect();
    let data = json!({
        "periodDays": ctx.range.period_days,
        "rows": page_rows,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "dateBasis": EXPENSE_DATE_BASIS,
    });
    respond(
        data,
        meta(
            &ctx,
            &q,
            json!({"categories": total, "total": number(summary.total)}),
        ),
    )
}

/// GET /api/business-analytics/expenses/list
pub async fn expenses_list(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_expenses(&q)?;
    let (page, page_size) = pagination(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let sort = q.sort.clone().unwrap_or_else(|| "expenseDate".into());
    let dir = q.dir.clone().unwrap_or_else(|| "desc".into());
    let (total, rows) = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            expense_list(
                conn,
                tenant_id,
                &q,
                ctx.range.start_ms,
                ctx.range.end_ms,
                &sort,
                &dir,
                (page - 1) * page_size,
                page_size,
            )
            .await
        })
    })
    .await?;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let data = json!({
        "periodDays": ctx.range.period_days,
        "rows": rows.iter().map(|r| json!({
            "id": r.id,
            "description": r.description,
            "amount": number(r.amount),
            "taxAmount": number(r.tax_amount),
            "total": number(r.amount + r.tax_amount),
            "expenseDate": iso_string(r.expense_date_ms),
            "referenceNo": r.reference_no,
            "category": {
                "id": r.category_id,
                "name": r.category_name,
                "expenseKind": classify_kind(&r.expense_kind),
            },
        })).collect::<Vec<_>>(),
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "dateBasis": EXPENSE_DATE_BASIS,
    });
    respond(data, meta(&ctx, &q, json!({"rows": total})))
}

/// GET /api/business-analytics/expenses — pnl getExpensesSummary:
/// company-level rollup, data = summariseExpenses verbatim.
pub async fn expenses_root(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    // Node fetches with NO expense narrow (filter shapes range only).
    let bare = FilterQuery::default();
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            expense_rows(conn, tenant_id, &bare, ctx.range.start_ms, ctx.range.end_ms).await
        })
    })
    .await?;
    let summary = summarise_expenses(&rows, ctx.range.start_ms, ctx.range.end_ms);
    let data = json!({
        "total": number(summary.total),
        "byCategory": summary.by_category.iter().map(|(id, name, kind, total)| json!({
            "categoryId": id,
            "name": name,
            "expenseKind": kind,
            "total": number(*total),
        })).collect::<Vec<_>>(),
        "byKind": {
            "fixed": number(summary.fixed),
            "variable": number(summary.variable),
            "unclassified": number(summary.unclassified),
        },
    });
    let meta = build_meta(&ctx, &q, json!({}), "actual", json!({}), "expenseDate");
    respond(data, meta)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    fn row(amount: i64, tax: i64, at: i64, kind: &str) -> ExpenseRow {
        ExpenseRow {
            amount: Decimal::from(amount),
            tax_amount: Decimal::from(tax),
            expense_date_ms: at,
            category_id: "c1".into(),
            category_name: "Rent".into(),
            expense_kind: kind.into(),
        }
    }
    #[test]
    fn summarise_kinds_and_range() {
        let rows = vec![
            row(100, 15, 10, "fixed"),
            row(50, 0, 20, "weird"),
            row(999, 0, 999, "variable"),
        ];
        let s = summarise_expenses(&rows, 0, 100);
        assert_eq!(s.total, Decimal::from(165));
        assert_eq!(s.fixed, Decimal::from(115));
        assert_eq!(s.unclassified, Decimal::from(50));
        assert_eq!(s.by_category.len(), 1);
    }
}
