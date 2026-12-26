//! Inventory lot/cohort/ledger fetch. Node:
//! `analytics-inventory.service.ts` fetchLots/fetchCohort/
//! fetchLedgerSeries + reconstruction math.
use ecomate_db::with_tenant;
use ecomate_domain::analytics::{dhaka_date_parts, iso_string};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

use super::cohort::{CohortMode, fetch_orders};
use super::context::{Ctx, build_meta};
use super::dto::{ApiError, FilterQuery, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts};
use super::metric::{resolve_return, resolve_revenue_event};
use super::repo::{dec, epoch_ms, int_opt, text, ts};

pub(crate) const MOVEMENT_RATIONALE: &str = "Default 30/90-day policy: Fast means the closing stock would turn within 30 days of inventory; Slow means it would sit for more than 90 days. Dead is measured (0 units sold in period with stock on hand). Not a universal truth — the UI labels the policy.";

pub(crate) struct Lot {
    pub(crate) product_id: String,
    pub(crate) variant_id: Option<String>,
    pub(crate) quantity: i64,
    pub(crate) unit_cost: Decimal,
    pub(crate) received_at_ms: i64,
    pub(crate) consumptions: Vec<(i64, i64)>,
    pub(crate) restorations: Vec<(i64, i64)>,
}
impl Lot {
    pub(crate) fn remaining_at(&self, t: i64) -> i64 {
        let consumed: i64 = self
            .consumptions
            .iter()
            .filter(|(_, at)| *at <= t)
            .map(|(q, _)| q)
            .sum();
        let restored: i64 = self
            .restorations
            .iter()
            .filter(|(_, at)| *at <= t)
            .map(|(q, _)| q)
            .sum();
        (self.quantity - (consumed - restored)).max(0)
    }
}

pub(crate) fn reconstruct(lots: &[Lot], t: i64) -> (Decimal, i64, i64) {
    let (mut value, mut units, mut count) = (Decimal::ZERO, 0i64, 0i64);
    for lot in lots {
        if lot.received_at_ms > t {
            continue;
        }
        let remaining = lot.remaining_at(t);
        value += Decimal::from(remaining) * lot.unit_cost;
        units += remaining;
        count += 1;
    }
    (value, units, count)
}

pub(crate) struct Cohort {
    pub(crate) cogs: Decimal,
    pub(crate) units_by_key: HashMap<String, (String, Option<String>, i64)>,
    pub(crate) recognised_orders: i64,
}

/// Ledger series SQL. `ManagedStockLedger` has NO `warehouseId`
/// column (schema.prisma + baseline DDL) — referencing it behind a
/// `($5 = false OR ...)` guard still fails at parse time with
/// 42703, 500ing every inventory endpoint. Emit the warehouse
/// clause only for tables that have the column; bind count/order
/// ($1..$8) is identical either way.
pub(crate) fn ledger_sql(table: &str, date_col: &str, has_warehouse: bool) -> String {
    let warehouse_clause = if has_warehouse {
        "AND ($5::boolean = false OR e.\"warehouseId\" = $6)"
    } else {
        "AND ($5::boolean = false OR $6::text IS NULL)"
    };
    format!(
        "SELECT e.\"productId\" AS product_id, e.\"variantId\" AS variant_id, \
         e.\"stockAfter\"::bigint AS stock_after, {} AS at_ms \
         FROM \"{table}\" e WHERE e.tenant_id = $1::uuid \
         AND ($2::text IS NULL OR e.\"productId\" = $2) \
         AND ($3::boolean = false OR e.\"variantId\" IS NOT DISTINCT FROM $4) \
         {warehouse_clause} \
         AND e.\"{date_col}\" >= ($7::timestamptz AT TIME ZONE 'UTC') \
         AND e.\"{date_col}\" <= ($8::timestamptz AT TIME ZONE 'UTC') \
         ORDER BY e.\"{date_col}\" ASC, e.id ASC",
        epoch_ms(&format!("e.\"{date_col}\""))
    )
}

pub(crate) async fn fetch_all(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    q: &FilterQuery,
    ctx: &Ctx,
) -> Result<(Vec<Lot>, i64, Cohort, HashMap<String, Vec<i64>>), ApiError> {
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        let q = q.clone();
        Box::pin(async move {
            // valuation cohort ids when category/search set
            let scoped_ids: Option<Vec<String>> =
                if q.category_id.is_some() || q.search.is_some() {
                    let pattern = q.search.as_ref().map(|s| {
                        format!(
                            "%{}%",
                            s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
                        )
                    });
                    let rows = sqlx::query(
                        "SELECT pr.id FROM \"Product\" pr WHERE pr.tenant_id = $1::uuid \
                         AND pr.\"isActive\" = true \
                         AND ($2::text IS NULL OR pr.\"categoryId\" = $2) \
                         AND ($3::text IS NULL OR pr.name ILIKE $3 OR pr.sku ILIKE $3)",
                    )
                    .bind(tenant_id)
                    .bind(&q.category_id)
                    .bind(&pattern)
                    .fetch_all(&mut *conn)
                    .await?;
                    Some(rows.iter().filter_map(|r| text(r, "id")).collect())
                } else {
                    None
                };
            let lot_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT lot.id, lot.quantity::bigint AS quantity, lot.\"unitCost\"::text AS unit_cost, \
                 {} AS received_ms, lot.\"productId\" AS product_id, \
                 lot.\"variantId\" AS variant_id, lot.\"warehouseId\" AS warehouse_id \
                 FROM \"CostingLot\" lot WHERE lot.tenant_id = $1::uuid \
                 AND lot.\"receivedAt\" <= ($2::timestamptz AT TIME ZONE 'UTC') \
                 AND ($3::text IS NULL OR lot.\"warehouseId\" = $3) \
                 AND ($4::text IS NULL OR lot.\"productId\" = $4) \
                 AND ($5::boolean = false OR lot.\"variantId\" IS NOT DISTINCT FROM $6)",
                epoch_ms("lot.\"receivedAt\"")
            )))
            .bind(tenant_id)
            .bind(ts(end))
            .bind(&q.warehouse_id)
            .bind(&q.product_id)
            .bind(q.variant_id.is_some())
            .bind(&q.variant_id)
            .fetch_all(&mut *conn)
            .await?;
            let mut lots: Vec<(String, Lot)> = lot_rows
                .iter()
                .filter_map(|r| {
                    let product_id = text(r, "product_id")?;
                    if let Some(ids) = &scoped_ids
                        && !ids.contains(&product_id)
                    {
                        return None;
                    }
                    Some((
                        text(r, "id").unwrap_or_default(),
                        Lot {
                            product_id,
                            variant_id: text(r, "variant_id"),
                            quantity: int_opt(r, "quantity").unwrap_or(0),
                            unit_cost: dec(r, "unit_cost"),
                            received_at_ms: int_opt(r, "received_ms").unwrap_or(0),
                            consumptions: Vec::new(),
                            restorations: Vec::new(),
                        },
                    ))
                })
                .collect();
            // inactive exclusion
            let mut inactive_excluded = 0i64;
            if !lots.is_empty() {
                let ids: Vec<String> = lots.iter().map(|(_, l)| l.product_id.clone()).collect();
                let rows = sqlx::query(
                    "SELECT pr.id, pr.\"isActive\" AS active FROM \"Product\" pr \
                     WHERE pr.tenant_id = $1::uuid AND pr.id = ANY($2)",
                )
                .bind(tenant_id)
                .bind(&ids)
                .fetch_all(&mut *conn)
                .await?;
                let inactive: HashSet<String> = rows
                    .iter()
                    .filter(|r| {
                        r.try_get::<Option<bool>, _>("active").ok().flatten() == Some(false)
                    })
                    .filter_map(|r| text(r, "id"))
                    .collect();
                let before = lots.len();
                lots.retain(|(_, l)| !inactive.contains(&l.product_id));
                inactive_excluded = (before - lots.len()) as i64;
            }
            let lot_ids: Vec<String> = lots.iter().map(|(id, _)| id.clone()).collect();
            if !lot_ids.is_empty() {
                let cons = sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT c.id, c.\"costingLotId\" AS lot_id, c.quantity::bigint AS quantity, \
                     {} AS created_ms FROM \"CostingLotConsumption\" c \
                     WHERE c.tenant_id = $1::uuid AND c.\"costingLotId\" = ANY($2)",
                    epoch_ms("c.\"createdAt\"")
                )))
                .bind(tenant_id)
                .bind(&lot_ids)
                .fetch_all(&mut *conn)
                .await?;
                let cons_ids: Vec<String> =
                    cons.iter().filter_map(|r| text(r, "id")).collect();
                let mut rest_by_cons: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
                if !cons_ids.is_empty() {
                    let rests = sqlx::query(sqlx::AssertSqlSafe(format!(
                        "SELECT r.\"consumptionId\" AS cons_id, r.quantity::bigint AS quantity, \
                         {} AS created_ms FROM \"CostingLotRestoration\" r \
                         WHERE r.tenant_id = $1::uuid AND r.\"consumptionId\" = ANY($2)",
                        epoch_ms("r.\"createdAt\"")
                    )))
                    .bind(tenant_id)
                    .bind(&cons_ids)
                    .fetch_all(&mut *conn)
                    .await?;
                    for r in &rests {
                        if let Some(cid) = text(r, "cons_id") {
                            rest_by_cons.entry(cid).or_default().push((
                                int_opt(r, "quantity").unwrap_or(0),
                                int_opt(r, "created_ms").unwrap_or(0),
                            ));
                        }
                    }
                }
                let index: HashMap<String, usize> = lots
                    .iter()
                    .enumerate()
                    .map(|(i, (id, _))| (id.clone(), i))
                    .collect();
                for r in &cons {
                    if let Some(i) = text(r, "lot_id").and_then(|id| index.get(&id).copied()) {
                        lots[i].1.consumptions.push((
                            int_opt(r, "quantity").unwrap_or(0),
                            int_opt(r, "created_ms").unwrap_or(0),
                        ));
                        if let Some(cid) = text(r, "id")
                            && let Some(rests) = rest_by_cons.get(&cid)
                        {
                            lots[i].1.restorations.extend(rests.iter().copied());
                        }
                    }
                }
            }
            let lots: Vec<Lot> = lots.into_iter().map(|(_, l)| l).collect();

            // recognised cohort units/cogs
            let orders =
                fetch_orders(conn, tenant_id, &q, CohortMode::Recognised, start, end).await?;
            let mut cohort = Cohort {
                cogs: Decimal::ZERO,
                units_by_key: HashMap::new(),
                recognised_orders: 0,
            };
            for o in &orders {
                let rev = resolve_revenue_event(
                    &o.timeline,
                    o.dispatch_delivered_at_ms,
                    &o.status_name,
                );
                let ret = resolve_return(&o.timeline, rev.revenue_date_ms);
                let recognised_in = rev.recognised
                    && rev.revenue_date_ms.is_some_and(|at| at >= start && at <= end);
                let return_in = ret.reverses_revenue
                    && ret.return_at_ms.is_some_and(|at| at >= start && at <= end);
                if !recognised_in && !return_in {
                    continue;
                }
                if recognised_in {
                    cohort.recognised_orders += 1;
                }
                for item in &o.items {
                    if let Some(w) = &q.warehouse_id
                        && item.source_warehouse_id.as_deref() != Some(w.as_str())
                    {
                        continue;
                    }
                    if let Some(p) = &q.product_id
                        && item.product_id.as_deref() != Some(p.as_str())
                    {
                        continue;
                    }
                    if q.variant_id.is_some() && item.variant_id != q.variant_id {
                        continue;
                    }
                    if let Some(c) = &q.category_id
                        && !item.category_ids.first().is_some_and(|first| first == c)
                    {
                        // Node: product.categoryId exact (primary only)
                        continue;
                    }
                    let product_id = item.product_id.clone().unwrap_or_default();
                    let line_cost = item.cost_snapshot.unwrap_or_default()
                        * Decimal::from(item.quantity);
                    if recognised_in {
                        cohort.cogs += line_cost;
                    }
                    if return_in {
                        cohort.cogs -= line_cost;
                    }
                    if !recognised_in {
                        continue;
                    }
                    let key = format!(
                        "{}|{}",
                        product_id,
                        item.variant_id.as_deref().unwrap_or("")
                    );
                    let e = cohort
                        .units_by_key
                        .entry(key)
                        .or_insert_with(|| (product_id, item.variant_id.clone(), 0));
                    e.2 += item.quantity;
                }
            }

            // ledger day-end series
            let mut series: HashMap<String, Vec<i64>> = HashMap::new();
            let mut entries: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
            for (table, date_col, warehouse) in [
                ("PhysicalInventoryLedger", "createdAt", true),
                ("ManagedStockLedger", "performedAt", false),
            ] {
                let rows = sqlx::query(sqlx::AssertSqlSafe(ledger_sql(table, date_col, warehouse)))
                .bind(tenant_id)
                .bind(&q.product_id)
                .bind(q.variant_id.is_some())
                .bind(&q.variant_id)
                .bind(warehouse && q.warehouse_id.is_some())
                .bind(&q.warehouse_id)
                .bind(ts(start))
                .bind(ts(end))
                .fetch_all(&mut *conn)
                .await?;
                for r in &rows {
                    if let (Some(pid), Some(stock), Some(at)) = (
                        text(r, "product_id"),
                        int_opt(r, "stock_after"),
                        int_opt(r, "at_ms"),
                    ) {
                        let key = format!(
                            "{}|{}",
                            pid,
                            text(r, "variant_id").as_deref().unwrap_or("")
                        );
                        entries.entry(key).or_default().push((at, stock));
                    }
                }
            }
            for (key, mut list) in entries {
                list.sort_by_key(|(at, _)| *at);
                let mut day_end: Vec<((i64, u32, u32), i64)> = Vec::new();
                for (at, stock) in list {
                    let day = dhaka_date_parts(at);
                    if let Some(last) = day_end.last_mut()
                        && last.0 == day
                    {
                        last.1 = stock;
                    } else {
                        day_end.push((day, stock));
                    }
                }
                // carry forward between first and last observed day
                let mut days = Vec::new();
                if let (Some(first), Some(last)) = (day_end.first(), day_end.last()) {
                    let to_num = |(y, m, d): (i64, u32, u32)| {
                        ecomate_domain::analytics::days_from_civil(y, m, d)
                    };
                    let mut prev = first.1;
                    let mut idx = 0usize;
                    let mut cursor = to_num(first.0);
                    let last_num = to_num(last.0);
                    while cursor <= last_num {
                        while idx < day_end.len() && to_num(day_end[idx].0) == cursor {
                            prev = day_end[idx].1;
                            idx += 1;
                        }
                        days.push(prev);
                        cursor += 1;
                    }
                }
                series.insert(key, days);
            }
            Ok::<_, ApiError>((lots, inactive_excluded, cohort, series))
        })
    })
    .await
}

pub(crate) fn meta(ctx: &Ctx, q: &FilterQuery, coverage: Value) -> Value {
    build_meta(
        ctx,
        q,
        json!({"inventory": coverage}),
        "actual",
        json!({
            "movementFastDoiMax": 30,
            "movementSlowDoiMin": 90,
            "movementRationale": MOVEMENT_RATIONALE,
        }),
        "Value CostingLot history; turnover COGS Delivered cohort; movement unit-DOI; stock-out ledger day-end (Dhaka)",
    )
}

pub(crate) fn now_iso() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    iso_string(ms)
}

pub(crate) async fn names(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    ids: &[String],
) -> Result<HashMap<String, String>, ApiError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = ids.to_vec();
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            let rows = sqlx::query(
                "SELECT pr.id, pr.name FROM \"Product\" pr \
                 WHERE pr.tenant_id = $1::uuid AND pr.id = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&ids)
            .fetch_all(&mut *conn)
            .await?;
            Ok::<_, ApiError>(
                rows.iter()
                    .filter_map(|r| Some((text(r, "id")?, text(r, "name")?)))
                    .collect(),
            )
        })
    })
    .await
}

pub(crate) fn validate_inventory(q: &FilterQuery) -> Result<(), ApiError> {
    validate(q)?;
    reject_p8(q)
}

/// Node `InventoryService.valuation(params).totalValue` (FIFO):
/// Σ remainingQty×unitCost over CostingLots (remainingQty>0) of
/// active products with physical qty > 0, categoryId exact,
/// search ILIKE name/sku (wildcards escaped). Tenant-scoped
/// (RLS + explicit tenant_id, as Node's tenant context).
pub(crate) const DELEGATED_VALUATION_SQL: &str = "WITH pi_agg AS (SELECT \"productId\", SUM(quantity) AS total_qty \
       FROM \"PhysicalInventory\" WHERE tenant_id = $1::uuid GROUP BY \"productId\"), \
     cl_agg AS (SELECT \"productId\", SUM(\"remainingQty\" * \"unitCost\") AS fifo_value \
       FROM \"CostingLot\" WHERE tenant_id = $1::uuid AND \"remainingQty\" > 0 \
       GROUP BY \"productId\") \
     SELECT COALESCE(SUM(COALESCE(cl_agg.fifo_value, 0)), 0)::text AS total \
     FROM \"Product\" p \
     LEFT JOIN pi_agg ON pi_agg.\"productId\" = p.id \
     LEFT JOIN cl_agg ON cl_agg.\"productId\" = p.id \
     WHERE p.tenant_id = $1::uuid AND p.\"isActive\" = true \
       AND ($2::text IS NULL OR p.\"categoryId\" = $2) \
       AND ($3::text IS NULL OR p.name ILIKE $3 ESCAPE '\\' OR p.sku ILIKE $3 ESCAPE '\\') \
       AND COALESCE(pi_agg.total_qty, 0) > 0";

pub(crate) async fn delegated_valuation_total(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    category_id: Option<String>,
    search: Option<String>,
) -> Result<Decimal, ApiError> {
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            let pattern = search.as_ref().map(|s| {
                format!(
                    "%{}%",
                    s.replace('\\', "\\\\")
                        .replace('%', "\\%")
                        .replace('_', "\\_")
                )
            });
            let row = sqlx::query(DELEGATED_VALUATION_SQL)
                .bind(tenant_id)
                .bind(&category_id)
                .bind(&pattern)
                .fetch_one(&mut *conn)
                .await
                .map_err(|e| {
                    tracing::error!(error = %e, "delegated valuation query failed");
                    ApiError(ecomate_core::error::HttpError::internal())
                })?;
            Ok::<_, ApiError>(dec(&row, "total"))
        })
    })
    .await
}

/// Node `reconcileInventoryBasis`: relative tolerance 0.005,
/// scale max(1, |delegated|). Returns (basis, reason).
pub(crate) fn reconcile_basis(
    reconstructed: Decimal,
    delegated: Decimal,
) -> (&'static str, Option<String>) {
    let scale = delegated.abs().max(Decimal::ONE);
    if (reconstructed - delegated).abs() / scale <= Decimal::new(5, 3) {
        ("reconstructed", None)
    } else {
        (
            "closing_only",
            Some(format!(
                "reconstructed close (৳{reconstructed}) diverges from the FIFO valuation (৳{delegated}) — lot history is incomplete"
            )),
        )
    }
}

#[cfg(test)]
mod valuation_tests {
    use super::*;
    #[test]
    fn reconcile_tolerance() {
        assert_eq!(
            reconcile_basis(Decimal::from(100), Decimal::from(100)).0,
            "reconstructed"
        );
        assert_eq!(
            reconcile_basis(Decimal::from(100), Decimal::ZERO).0,
            "closing_only"
        );
        assert_eq!(
            reconcile_basis(Decimal::ZERO, Decimal::ZERO).0,
            "reconstructed"
        );
        let (_, reason) = reconcile_basis(Decimal::from(50), Decimal::from(100));
        assert!(matches!(reason, Some(r) if r.contains("lot history is incomplete")));
    }

    #[test]
    fn managed_ledger_sql_never_references_warehouse_id() {
        // ManagedStockLedger has no warehouseId column; a guarded
        // reference still 42703s at parse time (inventory/value 500).
        let managed = ledger_sql("ManagedStockLedger", "performedAt", false);
        assert!(!managed.contains("warehouseId"), "{managed}");
        assert!(managed.contains("$8"), "bind count preserved: {managed}");
        let physical = ledger_sql("PhysicalInventoryLedger", "createdAt", true);
        assert!(physical.contains("e.\"warehouseId\" = $6"), "{physical}");
    }

    #[test]
    fn delegated_valuation_sql_matches_schema_columns() {
        // CostingLot.remainingQty int, unitCost decimal(12,2);
        // PhysicalInventory.quantity int; tenant_id uuid everywhere.
        for frag in [
            "\"remainingQty\" * \"unitCost\"",
            "SUM(quantity)",
            "tenant_id = $1::uuid",
            "p.\"isActive\" = true",
            "p.\"categoryId\" = $2",
        ] {
            assert!(DELEGATED_VALUATION_SQL.contains(frag), "missing {frag}");
        }
    }
}
