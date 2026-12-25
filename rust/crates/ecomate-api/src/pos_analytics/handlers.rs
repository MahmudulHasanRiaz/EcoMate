//! Thin pos-analytics handlers (Node pos-analytics.service.ts
//! getOverview/getTransactions/buildExport). Export workbook is
//! written by xlsx.rs (stored-zip XLSX, Node layout/styles).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct PosAnalyticsState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

struct ReportRow {
    order_id: String,
    display_id: String,
    reporting_at_ms: i64,
    customer_name: String,
    staff_name: String,
    items_summary: String,
    quantity: i64,
    discount: f64,
    gross_total: f64,
    refunds_total: f64,
    net_total: f64,
    payment_methods: Vec<String>,
    status: String,
    fully_refunded: bool,
    /// Node lines: (name, qty, unitPrice) per order item.
    lines: Vec<(String, i64, f64)>,
}

fn num(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.parse().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn str_field<'a>(o: &'a Value, k: &str) -> Option<&'a str> {
    o.get(k).and_then(|v| v.as_str()).filter(|s| !s.is_empty())
}

/// Node toReportRow (inclusion guards mirror the SQL filters).
fn to_report_row(o: &Value) -> Option<ReportRow> {
    if o.get("trashedAt").is_some_and(|v| !v.is_null()) {
        return None;
    }
    if str_field(o, "source") != Some("POS") {
        return None;
    }
    if str_field(o, "kind").unwrap_or("SALE") != "SALE" {
        return None;
    }
    if str_field(o, "paymentStatus") != Some("PAID") {
        return None;
    }
    let status_name = str_field(o, "statusName").unwrap_or("Unknown");
    if matches!(
        status_name.to_lowercase().as_str(),
        "cancelled" | "returned" | "damaged"
    ) {
        return None;
    }
    let gross_total = round2(num(o.get("total")));
    let refunds_total = round2(
        o.get("refunds")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter(|r| {
                        matches!(str_field(r, "status"), Some("approved" | "completed"))
                            && r.get("processedAt").is_some_and(|v| !v.is_null())
                    })
                    .map(|r| num(r.get("amount")))
                    .sum::<f64>()
            })
            .unwrap_or(0.0),
    );
    let fully_refunded = (refunds_total * 100.0).round() >= (gross_total * 100.0).round();
    let net_total = if fully_refunded {
        0.0
    } else {
        round2(gross_total - refunds_total)
    };
    let items = o
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let lines: Vec<(String, i64, f64)> = if items.is_empty() {
        vec![("—".into(), 0, 0.0)]
    } else {
        items
            .iter()
            .map(|i| {
                let name = str_field(i, "productName")
                    .or_else(|| str_field(i, "variantProductName"))
                    .or_else(|| str_field(i, "comboName"))
                    .or_else(|| str_field(i, "variantSku"))
                    .unwrap_or("Item");
                (
                    name.to_string(),
                    num(i.get("quantity")) as i64,
                    round2(num(i.get("price"))),
                )
            })
            .collect()
    };
    let joined = lines
        .iter()
        .map(|(n, q, _)| format!("{n} ×{q}"))
        .collect::<Vec<_>>()
        .join(", ");
    // Node slices by UTF-16 units; chars approximation noted.
    let items_summary = if joined.chars().count() > 120 {
        format!("{}…", joined.chars().take(117).collect::<String>())
    } else {
        joined
    };
    let payments = o
        .get("payments")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let paid: Vec<&Value> = payments
        .iter()
        .filter(|p| str_field(p, "status") == Some("PAID"))
        .collect();
    let mut payment_methods: Vec<String> = Vec::new();
    for p in &paid {
        let code = str_field(p, "gatewayCode")
            .unwrap_or("undefined")
            .to_string();
        if !payment_methods.contains(&code) {
            payment_methods.push(code);
        }
    }
    // reportingAt: latest PAID verifiedAt else createdAt, else
    // order createdAt (Node reportingAtOf).
    let mut latest: Option<i64> = None;
    for p in &paid {
        let at = str_field(p, "verifiedAt")
            .or_else(|| str_field(p, "createdAt"))
            .and_then(parse_iso_ms);
        if let Some(at) = at
            && latest.is_none_or(|l| at > l)
        {
            latest = Some(at);
        }
    }
    let reporting_at_ms = latest
        .or_else(|| str_field(o, "createdAt").and_then(parse_iso_ms))
        .unwrap_or(0);
    let staff_name = [
        str_field(o, "cashierFirstName"),
        str_field(o, "cashierLastName"),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ");
    Some(ReportRow {
        order_id: str_field(o, "id").unwrap_or_default().to_string(),
        display_id: str_field(o, "displayId").unwrap_or_default().to_string(),
        reporting_at_ms,
        customer_name: str_field(o, "guestName")
            .or_else(|| str_field(o, "customerName"))
            .or_else(|| str_field(o, "guestPhone"))
            .or_else(|| str_field(o, "customerPhone"))
            .unwrap_or("Walk-in")
            .to_string(),
        staff_name: if staff_name.trim().is_empty() {
            "Unknown".into()
        } else {
            staff_name.trim().to_string()
        },
        items_summary,
        quantity: items.iter().map(|i| num(i.get("quantity")) as i64).sum(),
        discount: round2(num(o.get("discount"))),
        gross_total,
        refunds_total,
        net_total,
        payment_methods,
        status: if fully_refunded {
            "Refunded".into()
        } else {
            status_name.to_string()
        },
        fully_refunded,
        lines,
    })
}

struct Ctx {
    range: PosRange,
    scope: String,
    rows: Vec<ReportRow>,
    showroom_name: String,
    showroom_slug: String,
}

/// Node resolveContext + collectRows in one read-only tx.
async fn collect(
    s: &PosAnalyticsState,
    t: Uuid,
    headers: &HeaderMap,
    user_id: &str,
    q: &ValidatedQuery,
) -> Result<Ctx, ApiError> {
    let session_id = headers
        .get("x-pos-session-id")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad("POS session required (x-pos-session-id header)"))?;
    let range = resolve_range(q, now_ms())?;
    // Node: mineCashierId = userId; falsy userId omits the filter.
    let mine = if q.scope == "mine" && !user_id.is_empty() {
        Some(user_id.to_string())
    } else {
        None
    };
    let range_end_iso = iso_ms(range.end_ms);
    let (orders, showroom_name, showroom_slug) = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                let session = repo::get_session(conn, t, &session_id).await?;
                let Some(session) = session else {
                    return Err(ApiError::bad("POS session not found"));
                };
                if session.status != "open" {
                    return Err(ApiError::bad("POS session is not active"));
                }
                let (Some(showroom_id), Some(showroom_type)) =
                    (session.showroom_id, session.showroom_type)
                else {
                    return Err(ApiError::bad(
                        "POS session must belong to a showroom warehouse",
                    ));
                };
                if showroom_type != "showroom" {
                    return Err(ApiError::bad(
                        "POS session must belong to a showroom warehouse",
                    ));
                }
                let orders =
                    repo::fetch_orders(conn, t, &showroom_id, mine.as_deref(), &range_end_iso)
                        .await?;
                Ok::<_, ApiError>((
                    orders,
                    session.showroom_name.unwrap_or_default(),
                    session.showroom_slug.unwrap_or_default(),
                ))
            })
        },
    )
    .await?;
    let rows = orders
        .iter()
        .filter_map(to_report_row)
        .filter(|r| r.reporting_at_ms >= range.start_ms && r.reporting_at_ms <= range.end_ms)
        .collect();
    Ok(Ctx {
        range,
        scope: q.scope.clone(),
        rows,
        showroom_name,
        showroom_slug,
    })
}

fn meta(ctx: &Ctx) -> Value {
    json!({
        "range": {"from": ctx.range.from, "to": ctx.range.to},
        "scope": ctx.scope,
        "formulaVersion": FORMULA_VERSION,
        "dateBasis": DATE_BASIS,
    })
}

pub async fn overview(
    State(s): State<PosAnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Query(q): Query<PosQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let q = validate(&q)?;
    let user_id = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let ctx = collect(&s, t, &headers, &user_id, &q).await?;
    let rows: Vec<&ReportRow> = ctx.rows.iter().filter(|r| !r.fully_refunded).collect();
    let gross = round2(rows.iter().map(|r| r.gross_total).sum());
    let refunds = round2(rows.iter().map(|r| r.refunds_total).sum());
    let net = round2(rows.iter().map(|r| r.net_total).sum());
    let total_orders = rows.len() as i64;
    Ok(Json(json!({
        "data": {
            "netSales": net,
            "grossSales": gross,
            "refundsTotal": refunds,
            "discountTotal": round2(rows.iter().map(|r| r.discount).sum::<f64>()),
            "totalOrders": total_orders,
            "unitsSold": rows.iter().map(|r| r.quantity).sum::<i64>(),
            "avgOrderValue": if total_orders > 0 {
                round2(net / total_orders as f64)
            } else { 0.0 },
        },
        "meta": meta(&ctx),
    })))
}

pub async fn transactions(
    State(s): State<PosAnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Query(q): Query<PosQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let q = validate(&q)?;
    let user_id = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let ctx = collect(&s, t, &headers, &user_id, &q).await?;
    let mut m = meta(&ctx);
    let mut rows = ctx.rows;
    let desc = q.order != "asc";
    rows.sort_by(|a, b| {
        let d = if q.sort == "total" {
            a.net_total
                .partial_cmp(&b.net_total)
                .unwrap_or(std::cmp::Ordering::Equal)
        } else {
            a.reporting_at_ms.cmp(&b.reporting_at_ms)
        };
        let d = if desc { d.reverse() } else { d };
        if d != std::cmp::Ordering::Equal {
            return d;
        }
        a.display_id.cmp(&b.display_id)
    });
    let page = q.page.max(1);
    let page_size = q.page_size.clamp(1, 100);
    let total = rows.len() as i64;
    let total_pages = ((total as f64 / page_size as f64).ceil() as i64).max(1);
    let start = ((page - 1) * page_size) as usize;
    let slice: Vec<Value> = rows
        .iter()
        .skip(start)
        .take(page_size as usize)
        .map(|r| {
            json!({
                "orderId": r.order_id,
                "displayId": r.display_id,
                "reportingAt": iso_ms(r.reporting_at_ms),
                "customerName": r.customer_name,
                "staffName": r.staff_name,
                "itemsSummary": r.items_summary,
                "quantity": r.quantity,
                "discount": r.discount,
                "total": r.net_total,
                "paymentMethods": r.payment_methods,
                "status": r.status,
            })
        })
        .collect();
    if let Value::Object(ref mut o) = m {
        o.insert("page".into(), json!(page));
        o.insert("pageSize".into(), json!(page_size));
        o.insert("total".into(), json!(total));
        o.insert("totalPages".into(), json!(total_pages));
    }
    Ok(Json(json!({"data": slice, "meta": m})))
}

/// Node allocateAcrossLines: proportional to line gross, integer
/// cents, residual on the last line; no-gross lines split evenly.
fn allocate_across_lines(line_gross: &[f64], amount: f64) -> Vec<f64> {
    let n = line_gross.len();
    if n == 0 {
        return Vec::new();
    }
    let cents = (if amount.is_finite() { amount } else { 0.0 } * 100.0).round() as i64;
    let total_gross: f64 = line_gross.iter().sum();
    let mut shares: Vec<i64> = Vec::with_capacity(n);
    let mut allocated: i64 = 0;
    for (i, gross) in line_gross.iter().enumerate() {
        if i == n - 1 {
            shares.push(cents - allocated);
            break;
        }
        let share = if total_gross > 0.0 {
            ((cents as f64 * gross) / total_gross).floor() as i64
        } else {
            (cents as f64 / n as f64).floor() as i64
        };
        allocated += share;
        shares.push(share);
    }
    shares.into_iter().map(|c| c as f64 / 100.0).collect()
}

/// Node dhakaWall: Asia/Dhaka date + HH:MM for an epoch-ms instant.
fn dhaka_wall(ms: i64) -> (String, String) {
    let shifted = iso_ms(ms + 6 * 60 * 60 * 1000);
    (shifted[0..10].to_string(), shifted[11..16].to_string())
}

/// Node safeSlug: runs of [^A-Za-z0-9-_] collapse to one '-'.
fn safe_slug(slug: &str) -> String {
    let mut out = String::with_capacity(slug.len());
    let mut in_bad = false;
    for c in slug.chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            out.push(c);
            in_bad = false;
        } else if !in_bad {
            out.push('-');
            in_bad = true;
        }
    }
    out
}

/// Node export: assertNotImpersonated, then buildExport workbook
/// (title/summary/header/detail/total, xlsx.rs writer). Detail
/// rows are per order ITEM with cent-exact allocation, so the
/// Line Total column sums to the TOTAL row = dashboard net.
pub async fn export(
    State(s): State<PosAnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Query(q): Query<PosQuery>,
) -> Result<axum::response::Response, ApiError> {
    use super::xlsx::{Cell, Row, Style, workbook_bytes};
    use axum::http::header;
    use axum::response::IntoResponse;
    let t = tenant(&ctx)?;
    if user.as_ref().is_some_and(|Extension(u)| u.impersonated) {
        return Err(ApiError::forbidden(
            "Data exports are not allowed during an impersonated session",
        ));
    }
    let q = validate(&q)?;
    let user_id = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let ctx = collect(&s, t, &headers, &user_id, &q).await?;

    // KPIs exclude fully-refunded orders (Node buildExport loop).
    let counted: Vec<&ReportRow> = ctx.rows.iter().filter(|r| !r.fully_refunded).collect();
    let gross = round2(counted.iter().map(|r| r.gross_total).sum());
    let refunds = round2(counted.iter().map(|r| r.refunds_total).sum());
    let net = round2(counted.iter().map(|r| r.net_total).sum());
    let discount = round2(counted.iter().map(|r| r.discount).sum());
    let orders = counted.len() as i64;
    let units: i64 = counted.iter().map(|r| r.quantity).sum();
    let avg = if orders > 0 {
        round2(net / orders as f64)
    } else {
        0.0
    };

    let text = |v: String, st: Style| (Cell::Text(v), st);
    let mut rows: Vec<Row> = Vec::with_capacity(ctx.rows.len() + 16);
    rows.push(vec![text("POS Sales Report".into(), Style::Title)]);
    rows.push(vec![text(
        format!("Showroom: {}", ctx.showroom_name),
        Style::Normal,
    )]);
    rows.push(vec![text(
        format!(
            "Period: {} to {} ({} days)",
            ctx.range.from, ctx.range.to, ctx.range.period_days
        ),
        Style::Normal,
    )]);
    let (gen_date, gen_time) = dhaka_wall(now_ms());
    rows.push(vec![text(
        format!("Generated: {gen_date} {gen_time} (Asia/Dhaka) by {user_id}"),
        Style::Normal,
    )]);
    rows.push(Vec::new());
    for (label, value) in [
        ("Gross sales (BDT)", gross),
        ("Refunds (BDT)", refunds),
        ("Net sales (BDT)", net),
        ("Discount (BDT)", discount),
        ("Orders counted", orders as f64),
        ("Units sold", units as f64),
        ("Avg order value (BDT)", avg),
    ] {
        rows.push(vec![
            text(label.into(), Style::LabelFill),
            (Cell::Num(value), Style::MoneyFill),
        ]);
    }
    rows.push(Vec::new());
    rows.push(
        [
            "Order No",
            "Date",
            "Time",
            "Customer",
            "Staff",
            "Product",
            "Qty",
            "Unit Price (BDT)",
            "Discount (BDT)",
            "Line Total (BDT)",
            "Payment Method",
            "Status",
        ]
        .into_iter()
        .map(|h| text(h.into(), Style::LabelFill))
        .collect(),
    );
    for row in &ctx.rows {
        let (date, time) = dhaka_wall(row.reporting_at_ms);
        let line_gross: Vec<f64> = row
            .lines
            .iter()
            .map(|(_, qty, price)| round2(*qty as f64 * price))
            .collect();
        let line_net = allocate_across_lines(
            &line_gross,
            if row.fully_refunded {
                0.0
            } else {
                row.net_total
            },
        );
        let line_discount = allocate_across_lines(
            &line_gross,
            if row.fully_refunded {
                0.0
            } else {
                row.discount
            },
        );
        for (idx, (name, qty, unit_price)) in row.lines.iter().enumerate() {
            rows.push(vec![
                text(row.display_id.clone(), Style::Normal),
                text(date.clone(), Style::Normal),
                text(time.clone(), Style::Normal),
                text(row.customer_name.clone(), Style::Normal),
                text(row.staff_name.clone(), Style::Normal),
                text(name.clone(), Style::Normal),
                (Cell::Num(*qty as f64), Style::Normal),
                (Cell::Num(*unit_price), Style::Money),
                (Cell::Num(line_discount[idx]), Style::Money),
                (Cell::Num(line_net[idx]), Style::Money),
                text(row.payment_methods.join("/"), Style::Normal),
                text(row.status.clone(), Style::Normal),
            ]);
        }
    }
    let mut total: Row = vec![text(
        format!("TOTAL (Net Sales, {orders} orders)"),
        Style::LabelFill,
    )];
    for _ in 0..8 {
        total.push((Cell::Empty, Style::Fill));
    }
    total.push((Cell::Num(net), Style::MoneyFill));
    total.push((Cell::Empty, Style::Fill));
    total.push((Cell::Empty, Style::Fill));
    rows.push(total);

    let filename = format!(
        "POS-Sales-{}-{}_{}.xlsx",
        safe_slug(&ctx.showroom_slug),
        ctx.range.from,
        ctx.range.to
    );
    Ok((
        axum::http::StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".to_string(),
            ),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        workbook_bytes(&rows),
    )
        .into_response())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn allocate_sums_exactly() {
        // Proportional with residual on last line.
        assert_eq!(
            allocate_across_lines(&[100.0, 50.0, 50.0], 10.01),
            vec![5.0, 2.5, 2.51]
        );
        // No gross: even split, residual last.
        assert_eq!(
            allocate_across_lines(&[0.0, 0.0, 0.0], 1.0),
            vec![0.33, 0.33, 0.34]
        );
        assert_eq!(allocate_across_lines(&[10.0], 0.0), vec![0.0]);
        assert!(allocate_across_lines(&[], 5.0).is_empty());
    }

    #[test]
    fn slug_and_wall() {
        assert_eq!(safe_slug("dhaka showroom #1"), "dhaka-showroom-1");
        assert_eq!(safe_slug("a--b_c"), "a--b_c");
        // 2026-12-22T05:00Z = 11:00 Dhaka.
        let ms = parse_iso_ms("2026-12-22T05:00:00.000Z").unwrap();
        assert_eq!(dhaka_wall(ms), ("2026-12-22".into(), "11:00".into()));
    }
}
