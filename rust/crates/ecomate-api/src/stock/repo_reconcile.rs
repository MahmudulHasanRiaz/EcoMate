//! Stock reconciliation finder/apply/fix-all/q8-settle (wave 28).
//!
//! Truth model (from valuation + physical-adjust evidence in this
//! module): for INVENTORY_CONTROLLED products the physical quantity
//! per (product, variant, warehouse) is the on-hand truth and the
//! FIFO costing lots for the same key must sum to it
//! (`reconciliationStatus` in handlers_reports). The finder reports
//! every key where physical != lot-remaining, plus reserved >
//! physical anomalies. Apply aligns lots to physical in ONE tenant
//! tx: surplus physical creates an adjustment lot at the latest
//! known unit cost (latest lot, else variant/product standardCost;
//! no cost basis = row skipped, never a guessed zero-cost lot),
//! surplus lots are consumed FIFO. Re-applying is a no-op because
//! the finder recomputes inside the tx (idempotent). q8-settle is
//! the superadmin settle leg: lot alignment for every row plus
//! clamping reserved quantities that exceed on-hand (physical and
//! managed) back to on-hand, each clamp ledgered.
//! Money is exact Decimal text end to end; tenant_id=$1::uuid.
use super::dto::ApiError;
use super::repo;
use super::repo_fifo;
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Clone, Debug)]
pub(super) struct ReconRow {
    pub row_id: String,
    pub product_id: String,
    pub product_name: Option<String>,
    pub variant_id: Option<String>,
    pub warehouse_id: String,
    pub physical_qty: i64,
    pub reserved_qty: i64,
    pub lot_qty: i64,
    /// Latest lot unit cost, else standardCost; exact text.
    pub unit_cost: Option<String>,
}
impl ReconRow {
    pub fn difference(&self) -> i64 {
        self.physical_qty - self.lot_qty
    }
    pub fn reserved_excess(&self) -> i64 {
        (self.reserved_qty - self.physical_qty).max(0)
    }
    pub fn mismatched(&self) -> bool {
        self.difference() != 0 || self.reserved_excess() > 0
    }
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.row_id, "rowId": self.row_id,
            "productId": self.product_id, "productName": self.product_name,
            "variantId": self.variant_id, "warehouseId": self.warehouse_id,
            "physicalQty": self.physical_qty, "reservedQty": self.reserved_qty,
            "lotQty": self.lot_qty, "difference": self.difference(),
            "reservedExcess": self.reserved_excess(),
            "unitCost": self.unit_cost.as_deref()
                .map(|c| repo::dec_num(repo::dec(Some(c)))),
            "status": if self.mismatched() { "RECONCILIATION_NEEDED" } else { "OK" },
            "action": if self.difference() > 0 { "create_lot" }
                      else if self.difference() < 0 { "consume_lots" }
                      else if self.reserved_excess() > 0 { "release_reserved_excess" }
                      else { "none" },
        })
    }
}

/// Finder: union of physical keys and lot keys for
/// INVENTORY_CONTROLLED products, deterministic id order.
pub(super) async fn find_rows(conn: &mut PgConnection, t: Uuid) -> Result<Vec<ReconRow>, ApiError> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(
        String,
        Option<String>,
        Option<String>,
        String,
        i64,
        i64,
        i64,
        Option<String>,
    )> = sqlx::query_as(
        r#"WITH phys AS (
             SELECT pi."productId" AS pid, pi."variantId" AS vid,
                    pi."warehouseId" AS wid,
                    SUM(pi.quantity)::bigint AS qty,
                    SUM(pi."reservedQuantity")::bigint AS res
             FROM "PhysicalInventory" pi
             JOIN "Product" p ON p.id=pi."productId" AND p.tenant_id=$1::uuid
             WHERE pi.tenant_id=$1::uuid
               AND p."availabilityMode"='INVENTORY_CONTROLLED'
             GROUP BY pi."productId", pi."variantId", pi."warehouseId"),
           lots AS (
             SELECT cl."productId" AS pid, cl."variantId" AS vid,
                    cl."warehouseId" AS wid,
                    SUM(cl."remainingQty")::bigint AS qty
             FROM "CostingLot" cl
             JOIN "Product" p ON p.id=cl."productId" AND p.tenant_id=$1::uuid
             WHERE cl.tenant_id=$1::uuid
               AND p."availabilityMode"='INVENTORY_CONTROLLED'
             GROUP BY cl."productId", cl."variantId", cl."warehouseId"),
           keys AS (
             SELECT pid, vid, wid FROM phys
             UNION SELECT pid, vid, wid FROM lots)
           SELECT k.pid, p.name, k.vid, k.wid,
                  COALESCE(ph.qty,0), COALESCE(ph.res,0), COALESCE(lo.qty,0),
                  COALESCE(
                    (SELECT cl."unitCost"::text FROM "CostingLot" cl
                     WHERE cl.tenant_id=$1::uuid AND cl."productId"=k.pid
                       AND cl."variantId" IS NOT DISTINCT FROM k.vid
                       AND cl."warehouseId"=k.wid
                     ORDER BY cl."receivedAt" DESC, cl.id DESC LIMIT 1),
                    (SELECT v."standardCost"::text FROM "ProductVariant" v
                     WHERE v.tenant_id=$1::uuid AND v.id=k.vid),
                    p."standardCost"::text)
           FROM keys k
           JOIN "Product" p ON p.id=k.pid AND p.tenant_id=$1::uuid
           LEFT JOIN phys ph ON ph.pid=k.pid
             AND ph.vid IS NOT DISTINCT FROM k.vid AND ph.wid=k.wid
           LEFT JOIN lots lo ON lo.pid=k.pid
             AND lo.vid IS NOT DISTINCT FROM k.vid AND lo.wid=k.wid
           ORDER BY k.pid ASC, k.vid ASC NULLS FIRST, k.wid ASC"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(rows
        .into_iter()
        .map(
            |(
                product_id,
                product_name,
                variant_id,
                warehouse_id,
                physical_qty,
                reserved_qty,
                lot_qty,
                unit_cost,
            )| {
                let row_id = format!(
                    "{}|{}|{}",
                    product_id,
                    variant_id.as_deref().unwrap_or(""),
                    warehouse_id
                );
                ReconRow {
                    row_id,
                    product_id,
                    product_name,
                    variant_id,
                    warehouse_id,
                    physical_qty,
                    reserved_qty,
                    lot_qty,
                    unit_cost: unit_cost
                        .filter(|c| repo::dec(Some(c)) > rust_decimal::Decimal::ZERO),
                }
            },
        )
        .collect())
}

pub(super) fn report(rows: &[ReconRow], dry_run: bool) -> Value {
    let mismatched: Vec<&ReconRow> = rows.iter().filter(|r| r.mismatched()).collect();
    json!({
        "dryRun": dry_run,
        "rows": mismatched.iter().map(|r| r.to_json()).collect::<Vec<_>>(),
        "summary": {
            "scanned": rows.len(),
            "mismatched": mismatched.len(),
            "ok": rows.len() - mismatched.len(),
            "totalDifference": mismatched.iter().map(|r| r.difference()).sum::<i64>(),
            "reservedExcess": mismatched.iter().map(|r| r.reserved_excess()).sum::<i64>(),
        },
    })
}

async fn ledger(
    conn: &mut PgConnection,
    t: Uuid,
    row: &ReconRow,
    qty: i64,
    direction: &str,
    reason: &str,
    performed_by: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "PhysicalInventoryLedger"
           (tenant_id,id,"productId","variantId","warehouseId",quantity,direction,
            "stockBefore","stockAfter","reservedBefore","reservedAfter",type,reason,
            "performedBy","unitCost")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::"MovementDirection",$8,$8,$9,$10,
                   'RECONCILIATION',$11,$12,$13::numeric)"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(&row.product_id)
    .bind(&row.variant_id)
    .bind(&row.warehouse_id)
    .bind(qty)
    .bind(direction)
    .bind(row.physical_qty)
    .bind(row.reserved_qty)
    .bind(row.reserved_qty)
    .bind(reason)
    .bind(performed_by)
    .bind(row.unit_cost.as_deref().map(repo::exact_unit_cost))
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

/// Align lots to physical for the selected rows (None = all).
/// Caller owns the tx; finder recomputes here so a replayed apply
/// finds difference 0 and writes nothing.
pub(super) async fn apply_rows(
    conn: &mut PgConnection,
    t: Uuid,
    selected: Option<&HashSet<String>>,
    dry_run: bool,
    reference: &str,
    performed_by: &str,
) -> Result<Value, ApiError> {
    let rows = find_rows(conn, t).await?;
    let mut applied: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    for row in rows.iter().filter(|r| r.mismatched()) {
        if let Some(sel) = selected
            && !sel.contains(&row.row_id)
        {
            continue;
        }
        let diff = row.difference();
        if diff == 0 {
            skipped.push(json!({"rowId": row.row_id,
                "reason": "reserved_excess_only_q8_settle"}));
            continue;
        }
        if row.physical_qty < 0 {
            skipped.push(json!({"rowId": row.row_id,
                "reason": "negative_physical_quantity"}));
            continue;
        }
        if dry_run {
            applied.push(json!({"rowId": row.row_id, "difference": diff,
                "action": if diff > 0 { "create_lot" } else { "consume_lots" },
                "dryRun": true}));
            continue;
        }
        if diff > 0 {
            let Some(unit_cost) = &row.unit_cost else {
                skipped.push(json!({"rowId": row.row_id,
                    "reason": "no_cost_basis"}));
                continue;
            };
            repo_fifo::create_adjustment_lot(
                conn,
                t,
                &row.product_id,
                row.variant_id.as_deref(),
                &row.warehouse_id,
                diff,
                unit_cost,
            )
            .await?;
            ledger(conn, t, row, diff, "IN", reference, performed_by).await?;
        } else {
            repo_fifo::consume_fifo(
                conn,
                t,
                &row.product_id,
                row.variant_id.as_deref(),
                &row.warehouse_id,
                -diff,
                "ADJUSTMENT",
                "ADJUSTMENT",
                reference,
                false,
            )
            .await
            .map_err(|s| s.api)?;
            ledger(conn, t, row, -diff, "OUT", reference, performed_by).await?;
        }
        applied.push(json!({"rowId": row.row_id, "difference": diff,
            "action": if diff > 0 { "create_lot" } else { "consume_lots" }}));
    }
    // Selected ids that no longer mismatch (replay) are reported,
    // not treated as errors: apply is idempotent.
    let mut already: Vec<String> = Vec::new();
    if let Some(sel) = selected {
        let mismatched_ids: HashSet<&str> = rows
            .iter()
            .filter(|r| r.mismatched())
            .map(|r| r.row_id.as_str())
            .collect();
        already = sel
            .iter()
            .filter(|id| !mismatched_ids.contains(id.as_str()))
            .cloned()
            .collect();
        already.sort();
    }
    Ok(json!({
        "dryRun": dry_run, "applied": applied, "skipped": skipped,
        "alreadyReconciled": already,
        "summary": {"scanned": rows.len(), "appliedCount": applied.len(),
                    "skippedCount": skipped.len()},
    }))
}

/// q8-settle: lot alignment (all rows) + reserved-excess clamp for
/// physical rows and managed product/variant counters. One tx.
pub(super) async fn q8_settle(
    conn: &mut PgConnection,
    t: Uuid,
    performed_by: &str,
) -> Result<Value, ApiError> {
    let reference = format!("q8-settle-{}", repo::now_millis());
    // Clamp first: finder reserved figures then read settled.
    let phys_clamped: Vec<(String, Option<String>, String, i64, i64, i64)> = sqlx::query_as(
        r#"WITH old AS (
             SELECT id, "reservedQuantity" AS old_res FROM "PhysicalInventory"
             WHERE tenant_id=$1::uuid
               AND "reservedQuantity" > GREATEST(quantity,0))
           UPDATE "PhysicalInventory" AS pi
           SET "reservedQuantity"=GREATEST(pi.quantity,0),
               "updatedAt"=clock_timestamp()
           FROM old
           WHERE pi.tenant_id=$1::uuid AND pi.id=old.id
           RETURNING pi."productId", pi."variantId", pi."warehouseId",
                     pi.quantity, pi."reservedQuantity", old.old_res"#,
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    for (product_id, variant_id, warehouse_id, qty, reserved_after, reserved_before) in
        &phys_clamped
    {
        let row = ReconRow {
            row_id: String::new(),
            product_id: product_id.clone(),
            product_name: None,
            variant_id: variant_id.clone(),
            warehouse_id: warehouse_id.clone(),
            physical_qty: *qty,
            reserved_qty: *reserved_after,
            lot_qty: *qty,
            unit_cost: None,
        };
        ledger(
            conn,
            t,
            &row,
            reserved_before - reserved_after,
            "IN",
            &reference,
            performed_by,
        )
        .await?;
    }
    // Managed counters: reserved may never exceed on-hand.
    let managed_products = sqlx::query(
        r#"UPDATE "Product" AS p SET "reservedStock"=GREATEST(p.stock,0),
             "updatedAt"=clock_timestamp()
           WHERE p.tenant_id=$1::uuid
             AND p."reservedStock" > GREATEST(p.stock,0)"#,
    )
    .bind(t)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?
    .rows_affected();
    let managed_variants = sqlx::query(
        r#"UPDATE "ProductVariant" AS v SET "reservedStock"=GREATEST(v.stock,0),
             "updatedAt"=clock_timestamp()
           WHERE v.tenant_id=$1::uuid
             AND v."reservedStock" > GREATEST(v.stock,0)"#,
    )
    .bind(t)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?
    .rows_affected();
    let mut out = apply_rows(conn, t, None, false, &reference, performed_by).await?;
    if let Some(o) = out.as_object_mut() {
        o.insert("settled".into(), json!(true));
        o.insert(
            "reservedClamped".into(),
            json!({
                "physicalRows": phys_clamped.len(),
                "managedProducts": managed_products,
                "managedVariants": managed_variants,
            }),
        );
    }
    Ok(out)
}
