//! Thin pos-analytics handlers (Node pos-analytics.service.ts
//! getOverview/getTransactions; buildExport = 501 seam).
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
    let lines: Vec<(String, i64)> = if items.is_empty() {
        vec![("—".into(), 0)]
    } else {
        items
            .iter()
            .map(|i| {
                let name = str_field(i, "productName")
                    .or_else(|| str_field(i, "variantProductName"))
                    .or_else(|| str_field(i, "comboName"))
                    .or_else(|| str_field(i, "variantSku"))
                    .unwrap_or("Item");
                (name.to_string(), num(i.get("quantity")) as i64)
            })
            .collect()
    };
    let joined = lines
        .iter()
        .map(|(n, q)| format!("{n} ×{q}"))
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
    })
}

struct Ctx {
    range: PosRange,
    scope: String,
    rows: Vec<ReportRow>,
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
    let orders = with_tenant(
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
                repo::fetch_orders(conn, t, &showroom_id, mine.as_deref(), &range_end_iso).await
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

/// Node export: assertNotImpersonated, then buildExport
/// (ExcelJS workbook). Validation + session/range resolution
/// real; workbook generation honest 501.
pub async fn export(
    State(s): State<PosAnalyticsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Query(q): Query<PosQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if user.as_ref().is_some_and(|Extension(u)| u.impersonated) {
        return Err(ApiError::forbidden(
            "Data exports are not allowed during an impersonated session",
        ));
    }
    let q = validate(&q)?;
    let user_id = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let _ctx = collect(&s, t, &headers, &user_id, &q).await?;
    Err(ApiError::not_implemented(
        "not yet ported (wave13: pos-analytics export.xlsx — ExcelJS workbook seam absent)",
    ))
}
