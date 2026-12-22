//! Products list/detail/uncosted. Node:
//! `analytics-products.service.ts` getProducts/getProductDetail/getUncosted.
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::iso_string;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use super::cohort::{CohortMode, OrderRow, fetch_orders};
use super::context::{
    Ctx, bucket_edges, build_meta, fitting_granularity, granularity_name, number, resolve,
};
use super::dto::{ApiError, FilterQuery, HandlerResult, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::pnl::segment_filter;
use super::products_compute::{ProductPnl, Scope, VariantAcc, compute_product_pnl, roll_up_parent};
use super::products_envelop::envelop_row;
use super::repo::{int_opt, text};
use crate::tenant_middleware::TenantContext;

const LOW_MARGIN_RATIONALE: &str = "Default 10% policy: a product whose Contribution Margin is below 10% is flagged low-margin. Not a universal truth — the UI labels the policy.";
const MOVEMENT_RATIONALE: &str = "Default 30/90-day policy: Fast means the closing stock would turn within 30 days of inventory; Slow means it would sit for more than 90 days. Dead is measured (0 units sold in period with stock on hand). Not a universal truth — the UI labels the policy.";
const CONTRIBUTION_FLOOR: &str =
    "Product P&L stops at Contribution. Company operating expenses are not allocated to products.";

#[derive(Clone, Default)]
pub(crate) struct ProductInfo {
    pub(crate) name: String,
    pub(crate) stock: i64,
    pub(crate) variants: Vec<(String, String, i64)>, // id, label, stock
}

type ProductRowTuple = (String, Value, Decimal, Option<Decimal>, Option<Decimal>);

struct Built {
    ctx: Ctx,
    result: ProductPnl,
    info: HashMap<String, ProductInfo>,
    candidates: Vec<OrderRow>,
    rows: Vec<ProductRowTuple>,
}

async fn build(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    q: &FilterQuery,
) -> Result<Built, ApiError> {
    let ctx = resolve(q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let (orders, search_ids) = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            let orders =
                fetch_orders(conn, tenant_id, &q, CohortMode::Recognised, start, end).await?;
            let search_ids = match q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(search) => {
                    let pattern = format!(
                        "%{}%",
                        search
                            .replace('\\', "\\\\")
                            .replace('%', "\\%")
                            .replace('_', "\\_")
                    );
                    let rows = sqlx::query(
                        "SELECT pr.id FROM \"Product\" pr WHERE pr.tenant_id = $1::uuid \
                         AND pr.name ILIKE $2",
                    )
                    .bind(tenant_id)
                    .bind(pattern)
                    .fetch_all(&mut *conn)
                    .await?;
                    Some(
                        rows.iter()
                            .filter_map(|r| text(r, "id"))
                            .collect::<HashSet<String>>(),
                    )
                }
                None => None,
            };
            Ok::<_, ApiError>((orders, search_ids))
        })
    })
    .await?;
    let candidates = segment_filter(orders, q.customer_segment.as_deref(), start);
    let scope = Scope {
        product_id: q.product_id.clone(),
        variant_id: q.variant_id.clone(),
        category_id: q.category_id.clone(),
        warehouse_id: q.warehouse_id.clone(),
        product_ids: search_ids,
    };
    let result = compute_product_pnl(&candidates, start, end, &scope);
    let mut by_product: HashMap<String, Vec<VariantAcc>> = HashMap::new();
    let mut product_order: Vec<String> = Vec::new();
    for v in &result.variants {
        if !by_product.contains_key(&v.product_id) {
            product_order.push(v.product_id.clone());
        }
        by_product
            .entry(v.product_id.clone())
            .or_default()
            .push(v.clone());
    }
    let info = fetch_product_info(state, tenant_id, &product_order).await?;
    let empty = result.variants.is_empty();
    let rows = product_order
        .iter()
        .map(|pid| {
            let children = &by_product[pid];
            let parent = roll_up_parent(children);
            let row = envelop_row(
                pid,
                info.get(pid).map(|i| i.name.as_str()).unwrap_or(pid),
                children,
                info.get(pid),
                ctx.range.period_days,
                empty,
            );
            (
                pid.clone(),
                row,
                parent.net,
                parent.margin,
                parent.return_rate,
            )
        })
        .collect();
    Ok(Built {
        ctx,
        result,
        info,
        candidates,
        rows,
    })
}

async fn fetch_product_info(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    ids: &[String],
) -> Result<HashMap<String, ProductInfo>, ApiError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = ids.to_vec();
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            let rows = sqlx::query(
                "SELECT pr.id, pr.name, pr.stock::bigint AS stock FROM \"Product\" pr \
                 WHERE pr.tenant_id = $1::uuid AND pr.id = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await?;
            let variant_rows = sqlx::query(
                "SELECT pv.id, pv.\"productId\" AS \"productId\", pv.sku, \
                 pv.stock::bigint AS stock FROM \"ProductVariant\" pv \
                 WHERE pv.tenant_id = $1::uuid AND pv.\"productId\" = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await?;
            let mut map: HashMap<String, ProductInfo> = HashMap::new();
            for r in &rows {
                if let Some(id) = text(r, "id") {
                    map.insert(
                        id,
                        ProductInfo {
                            name: text(r, "name").unwrap_or_default(),
                            stock: int_opt(r, "stock").unwrap_or(0),
                            variants: Vec::new(),
                        },
                    );
                }
            }
            for r in &variant_rows {
                if let (Some(pid), Some(vid)) = (text(r, "productId"), text(r, "id"))
                    && let Some(info) = map.get_mut(&pid)
                {
                    info.variants.push((
                        vid.clone(),
                        text(r, "sku").unwrap_or(vid),
                        int_opt(r, "stock").unwrap_or(0),
                    ));
                }
            }
            Ok::<_, ApiError>(map)
        })
    })
    .await
}

fn meta(built: &Built, q: &FilterQuery) -> Value {
    build_meta(
        &built.ctx,
        q,
        json!({
            "uncostedUnits": built.result.totals_uncosted_units,
            "uncostedLines": built.result.totals_uncosted_lines,
        }),
        if built.result.totals_uncosted_units > 0 {
            "unavailable"
        } else {
            "actual"
        },
        json!({
            "lowContributionMargin": 0.1,
            "lowMarginRationale": LOW_MARGIN_RATIONALE,
            "movementFastDoiMax": 30,
            "movementSlowDoiMin": 90,
            "movementRationale": MOVEMENT_RATIONALE,
        }),
        "revenue-date (Delivered); returns at return transition; marketing per orderItemId attribution; fulfillment/fees allocated by lineNet weight",
    )
}

fn validate_products(q: &FilterQuery) -> Result<(), ApiError> {
    validate(q)?;
    reject_p8(q)
}

/// GET /api/business-analytics/products
pub async fn products_list(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_products(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let built = build(&state, tenant_id, &q).await?;
    let sort = q.sort.as_deref().unwrap_or("netSales");
    let dir: i32 = if q.dir.as_deref() == Some("asc") {
        1
    } else {
        -1
    };
    let mut rows = built.rows.clone();
    let metric =
        |r: &(String, Value, Decimal, Option<Decimal>, Option<Decimal>)| -> Option<Decimal> {
            match sort {
                "units" => r.1["units"]["value"].to_string().parse().ok(),
                "contribution" => r.1["contribution"]["value"].to_string().parse().ok(),
                "margin" => r.3,
                "returnRate" => r.4,
                _ => Some(r.2),
            }
        };
    rows.sort_by(|a, b| match (metric(a), metric(b)) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (Some(_), None) => std::cmp::Ordering::Less,
        (Some(av), Some(bv)) => {
            let ord = av.cmp(&bv);
            if dir == 1 { ord } else { ord.reverse() }
        }
    });
    let data = json!({
        "rows": rows.into_iter().map(|(_, r, _, _, _)| r).collect::<Vec<_>>(),
        "totals": {
            "netSales": number(built.result.totals_net),
            "contribution": number(built.result.totals_contribution),
            "units": built.result.totals_units,
        },
        "uncosted": {
            "units": built.result.totals_uncosted_units,
            "lines": built.result.totals_uncosted_lines,
        },
        "contributionFloor": CONTRIBUTION_FLOOR,
    });
    respond(data, meta(&built, &q))
}

/// GET /api/business-analytics/products/uncosted
pub async fn products_uncosted(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate_products(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let built = build(&state, tenant_id, &q).await?;
    let rows: Vec<Value> = built
        .result
        .uncosted
        .iter()
        .map(|l| {
            let info = built.info.get(&l.product_id);
            json!({
                "orderId": l.order_id,
                "orderItemId": l.order_item_id,
                "productId": l.product_id,
                "variantId": l.variant_id,
                "quantity": l.quantity,
                "lineNet": number(l.line_net),
                "productName": info.map(|i| i.name.clone()).unwrap_or_else(|| l.product_id.clone()),
                "variantLabel": match &l.variant_id {
                    Some(vid) => info
                        .and_then(|i| i.variants.iter().find(|(id, _, _)| id == vid))
                        .map(|(_, label, _)| label.clone())
                        .unwrap_or_else(|| vid.clone()),
                    None => "Simple product".to_string(),
                },
            })
        })
        .collect();
    let data = json!({
        "rows": rows,
        "totals": {
            "units": built.result.totals_uncosted_units,
            "lines": built.result.totals_uncosted_lines,
        },
    });
    respond(data, meta(&built, &q))
}

/// GET /api/business-analytics/products/{product_id}
pub async fn product_detail(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Path(product_id): Path<String>,
    Query(mut q): Query<FilterQuery>,
) -> HandlerResult {
    validate_products(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    q.product_id = Some(product_id.clone());
    let built = build(&state, tenant_id, &q).await?;
    let children: Vec<VariantAcc> = built
        .result
        .variants
        .iter()
        .filter(|v| v.product_id == product_id)
        .cloned()
        .collect();
    let info = built.info.get(&product_id);
    let name = info
        .map(|i| i.name.clone())
        .unwrap_or_else(|| product_id.clone());
    let parent = envelop_row(
        &product_id,
        &name,
        &children,
        info,
        built.ctx.range.period_days,
        children.is_empty(),
    );
    let variants: Vec<Value> = children
        .iter()
        .map(|c| {
            let mut single = envelop_row(
                &product_id,
                &name,
                std::slice::from_ref(c),
                info,
                built.ctx.range.period_days,
                false,
            );
            let (label, stock) = match &c.variant_id {
                Some(vid) => {
                    let found = info.and_then(|i| i.variants.iter().find(|(id, _, _)| id == vid));
                    (
                        found
                            .map(|(_, l, _)| l.clone())
                            .unwrap_or_else(|| vid.clone()),
                        found.map(|(_, _, s)| *s).unwrap_or(0),
                    )
                }
                None => (
                    "Simple product".to_string(),
                    info.map(|i| i.stock).unwrap_or(0),
                ),
            };
            if let Some(obj) = single.as_object_mut() {
                obj.insert("variantId".to_string(), json!(c.variant_id));
                obj.insert("variantLabel".to_string(), json!(label));
                obj.insert("stock".to_string(), json!(stock));
            }
            single
        })
        .collect();
    let requested = built.ctx.granularity;
    let effective =
        fitting_granularity(built.ctx.range.start_ms, built.ctx.range.end_ms, requested);
    let edges = bucket_edges(built.ctx.range.start_ms, built.ctx.range.end_ms, effective);
    let scope = Scope {
        product_id: Some(product_id.clone()),
        ..Default::default()
    };
    let points: Vec<Value> = edges
        .iter()
        .map(|edge| {
            let r = compute_product_pnl(&built.candidates, edge.start_ms, edge.end_ms, &scope);
            let row: Vec<&VariantAcc> = r
                .variants
                .iter()
                .filter(|v| v.product_id == product_id)
                .collect();
            let net: Decimal = row.iter().map(|v| v.gross - v.discount - v.returns).sum();
            let gross: Decimal = row.iter().map(|v| v.gross).sum();
            let recognised: HashSet<&String> = row
                .iter()
                .flat_map(|v| v.recognised_orders.iter())
                .collect();
            json!({
                "bucketStart": iso_string(edge.start_ms),
                "label": edge.label,
                "netSales": number(net),
                "grossSales": number(gross),
                "recognisedOrders": recognised.len(),
            })
        })
        .collect();
    let uncosted_rows: Vec<Value> = built
        .result
        .uncosted
        .iter()
        .filter(|l| l.product_id == product_id)
        .map(|l| {
            json!({
                "orderId": l.order_id, "orderItemId": l.order_item_id,
                "productId": l.product_id, "variantId": l.variant_id,
                "quantity": l.quantity, "lineNet": number(l.line_net),
            })
        })
        .collect();
    let data = json!({
        "product": {
            "id": product_id,
            "name": name,
            "stock": parent["stock"],
            "movementClass": parent["movementClass"],
            "doi": parent["doi"],
        },
        "parent": parent,
        "variants": variants,
        "trend": {
            "requestedGranularity": granularity_name(requested),
            "granularity": granularity_name(effective),
            "points": points,
        },
        "uncosted": {
            "units": parent["uncostedUnits"],
            "lines": parent["uncostedLines"],
            "rows": uncosted_rows,
        },
        "contributionFloor": CONTRIBUTION_FLOOR,
    });
    respond(data, meta(&built, &q))
}
