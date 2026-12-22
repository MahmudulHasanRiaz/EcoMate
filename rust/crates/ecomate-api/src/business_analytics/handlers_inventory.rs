//! Inventory ledger endpoint. Node: `analytics-inventory.service.ts`
//! getLedger + repo `stockLedgers` (detail variant). Quantities
//! only, never unitCost. Value/movement/stockouts stay honest 501
//! (delegated FIFO valuation + cohort legs) — see handlers.rs stubs.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::iso_string;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

use super::context::{build_meta, resolve};
use super::dto::{ApiError, FilterQuery, HandlerResult, inventory_pagination, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::repo::{epoch_ms, int_opt, text, ts};
use crate::tenant_middleware::TenantContext;

const DATE_BASIS_LEDGER: &str = "Ledger entry date (createdAt / performedAt), Dhaka day-end stock";

struct LedgerRow {
    value: Value,
    created_at_ms: i64,
}

async fn ledger_rows(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &FilterQuery,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<LedgerRow>, ApiError> {
    // Binds: $1 tenant $2 start $3 end $4 productId $5 variantSet
    // $6 variantId $7 warehouseId (physical only).
    let variant_set = q.variant_id.is_some();
    let phys = sqlx::query(AssertSqlSafe(format!(
        "SELECT pil.id, pil.\"productId\" AS \"productId\", pil.\"variantId\" AS \"variantId\", \
         pil.\"warehouseId\" AS \"warehouseId\", pil.quantity::bigint AS quantity, \
         pil.direction::text AS direction, pil.\"stockBefore\"::bigint AS \"stockBefore\", \
         pil.\"stockAfter\"::bigint AS \"stockAfter\", pil.type, pil.reason, \
         {} AS \"createdAtMs\" \
         FROM \"PhysicalInventoryLedger\" pil WHERE pil.tenant_id = $1::uuid \
         AND pil.\"createdAt\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
         AND pil.\"createdAt\" <= ($3::timestamptz AT TIME ZONE 'UTC') \
         AND ($4::text IS NULL OR pil.\"productId\" = $4) \
         AND (NOT $5::boolean OR pil.\"variantId\" IS NOT DISTINCT FROM $6::text) \
         AND ($7::text IS NULL OR pil.\"warehouseId\" = $7) \
         ORDER BY pil.\"createdAt\" DESC, pil.id ASC",
        epoch_ms("pil.\"createdAt\"")
    )))
    .bind(tenant_id)
    .bind(ts(start_ms))
    .bind(ts(end_ms))
    .bind(q.product_id.clone())
    .bind(variant_set)
    .bind(q.variant_id.clone())
    .bind(q.warehouse_id.clone())
    .fetch_all(&mut *conn)
    .await?;
    let managed = sqlx::query(AssertSqlSafe(format!(
        "SELECT msl.id, msl.\"productId\" AS \"productId\", msl.\"variantId\" AS \"variantId\", \
         msl.quantity::bigint AS quantity, msl.direction::text AS direction, \
         msl.\"stockBefore\"::bigint AS \"stockBefore\", \
         msl.\"stockAfter\"::bigint AS \"stockAfter\", msl.type::text AS type, msl.reason, \
         {} AS \"createdAtMs\" \
         FROM \"ManagedStockLedger\" msl WHERE msl.tenant_id = $1::uuid \
         AND msl.\"performedAt\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
         AND msl.\"performedAt\" <= ($3::timestamptz AT TIME ZONE 'UTC') \
         AND ($4::text IS NULL OR msl.\"productId\" = $4) \
         AND (NOT $5::boolean OR msl.\"variantId\" IS NOT DISTINCT FROM $6::text) \
         ORDER BY msl.\"performedAt\" DESC, msl.id ASC",
        epoch_ms("msl.\"performedAt\"")
    )))
    .bind(tenant_id)
    .bind(ts(start_ms))
    .bind(ts(end_ms))
    .bind(q.product_id.clone())
    .bind(variant_set)
    .bind(q.variant_id.clone())
    .fetch_all(&mut *conn)
    .await?;

    let mut rows: Vec<LedgerRow> = Vec::new();
    for r in &phys {
        let at = int_opt(r, "createdAtMs").unwrap_or(0);
        rows.push(LedgerRow {
            created_at_ms: at,
            value: json!({
                "id": text(r, "id"),
                "source": "physical",
                "productId": text(r, "productId"),
                "variantId": text(r, "variantId"),
                "warehouseId": text(r, "warehouseId"),
                "quantity": int_opt(r, "quantity"),
                "direction": text(r, "direction"),
                "stockBefore": int_opt(r, "stockBefore"),
                "stockAfter": int_opt(r, "stockAfter"),
                "type": text(r, "type"),
                "reason": text(r, "reason"),
                "createdAt": iso_string(at),
            }),
        });
    }
    for r in &managed {
        let at = int_opt(r, "createdAtMs").unwrap_or(0);
        rows.push(LedgerRow {
            created_at_ms: at,
            value: json!({
                "id": text(r, "id"),
                "source": "managed",
                "productId": text(r, "productId"),
                "variantId": text(r, "variantId"),
                "warehouseId": null,
                "quantity": int_opt(r, "quantity"),
                "direction": text(r, "direction"),
                "stockBefore": int_opt(r, "stockBefore"),
                "stockAfter": int_opt(r, "stockAfter"),
                "type": text(r, "type"),
                "reason": text(r, "reason"),
                "createdAt": iso_string(at),
            }),
        });
    }
    // Node: merged sort by createdAt ISO desc (stable).
    rows.sort_by_key(|a| std::cmp::Reverse(a.created_at_ms));
    Ok(rows)
}

/// GET /api/business-analytics/inventory/ledger
pub async fn inventory_ledger(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    if let Some(s) = &q.sort
        && ![
            "closingUnits",
            "unitsSold",
            "doi",
            "sellThrough",
            "stockoutDays",
        ]
        .contains(&s.as_str())
    {
        return Err(ApiError::bad(
            "sort must be one of the following values: closingUnits, unitsSold, doi, sellThrough, stockoutDays",
        ));
    }
    if let Some(d) = &q.dir
        && !["asc", "desc"].contains(&d.as_str())
    {
        return Err(ApiError::bad(
            "dir must be one of the following values: asc, desc",
        ));
    }
    let (page, page_size) = inventory_pagination(&q);
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            ledger_rows(conn, tenant_id, &q, ctx.range.start_ms, ctx.range.end_ms).await
        })
    })
    .await?;
    let total = rows.len() as i64;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let start = ((page - 1) * page_size) as usize;
    let data = json!({
        "periodDays": ctx.range.period_days,
        "rows": rows.into_iter().skip(start).take(page_size as usize)
            .map(|r| r.value).collect::<Vec<_>>(),
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "dateBasis": DATE_BASIS_LEDGER,
    });
    let meta = build_meta(
        &ctx,
        &q,
        json!({"inventory": {"entries": total}}),
        "actual",
        json!({
            "movementFastDoiMax": 30,
            "movementSlowDoiMin": 90,
            "movementRationale": "Default 30/90-day policy: Fast means the closing stock would turn within 30 days of inventory; Slow means it would sit for more than 90 days. Dead is measured (0 units sold in period with stock on hand). Not a universal truth — the UI labels the policy.",
        }),
        "Value CostingLot history; turnover COGS Delivered cohort; movement unit-DOI; stock-out ledger day-end (Dhaka)",
    );
    respond(data, meta)
}
