//! Order-create leg 23 physical allocation for INVENTORY_CONTROLLED
//! lines (Node `reserveLineInTx` + combo leg, `node-backend-final`).
//! Contract (StockRouter reserve): IC + Inventory Management ON
//! allocates physical stock at CREATE; IM OFF skips (no managed
//! fallback). Insufficient stock = Node 400, never 500.

use ecomate_core::error::HttpError;
use sqlx::PgConnection;
use uuid::Uuid;

use super::create_write::bad;

/// Reservation parent key (Node RES_TABLES).
pub(super) enum PhysicalKey<'a> {
    Item(&'a str),
    ComboComponent(&'a str),
}

impl PhysicalKey<'_> {
    fn tables(&self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Item(_) => (
                "PhysicalReservation",
                "PhysicalReservationAllocation",
                "orderItemId",
            ),
            Self::ComboComponent(_) => (
                "ComboComponentPhysicalReservation",
                "ComboComponentPhysicalReservationAllocation",
                "componentId",
            ),
        }
    }
    fn value(&self) -> &str {
        match self {
            Self::Item(v) | Self::ComboComponent(v) => v,
        }
    }
}

/// Allocate only IC + IM on (router skip/skip otherwise).
pub(super) fn should_allocate_physical(mode: Option<&str>, im_enabled: bool) -> bool {
    mode == Some("INVENTORY_CONTROLLED") && im_enabled
}

/// `isInventoryManagementEnabledInTx`: SystemSetting
/// `inventory_enabled` = 'true'.
pub(super) async fn inventory_management_enabled(
    conn: &mut PgConnection,
    tid: &str,
) -> Result<bool, HttpError> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT value FROM \"SystemSetting\" \
         WHERE tenant_id = $1::uuid AND key = 'inventory_enabled' LIMIT 1",
    )
    .bind(tid)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    Ok(row.is_some_and(|r| r.0 == "true"))
}

struct Availability {
    row_count: i64,
    total_available: i64,
    by_warehouse: Vec<(String, i64)>,
}

/// Availability summed across bins per warehouse.
async fn physical_availability(
    conn: &mut PgConnection,
    tid: &str,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<Availability, HttpError> {
    let rows: Vec<(String, i64, i64, i64)> = sqlx::query_as(
        "SELECT \"warehouseId\", COALESCE(SUM(quantity),0)::bigint, \
         COALESCE(SUM(\"reservedQuantity\"),0)::bigint, count(*)::bigint \
         FROM \"PhysicalInventory\" \
         WHERE tenant_id = $1::uuid AND \"productId\" = $2 \
           AND \"variantId\" IS NOT DISTINCT FROM $3 \
         GROUP BY \"warehouseId\" ORDER BY \"warehouseId\" ASC",
    )
    .bind(tid)
    .bind(product_id)
    .bind(variant_id.filter(|s| !s.is_empty()))
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    let by_warehouse: Vec<(String, i64)> = rows.iter().map(|r| (r.0.clone(), r.1 - r.2)).collect();
    Ok(Availability {
        row_count: rows.iter().map(|r| r.3).sum(),
        total_available: by_warehouse.iter().map(|r| r.1).sum(),
        by_warehouse,
    })
}

/// Preferred warehouse first; line never splits warehouses.
fn choose_warehouse(
    by_warehouse: &[(String, i64)],
    preferred: Option<&str>,
    quantity: i64,
) -> Option<String> {
    let mut candidates: Vec<&(String, i64)> = by_warehouse.iter().collect();
    candidates.sort_by(|a, b| {
        let ap = preferred == Some(a.0.as_str());
        let bp = preferred == Some(b.0.as_str());
        bp.cmp(&ap)
    });
    candidates
        .into_iter()
        .find(|(_, available)| *available >= quantity)
        .map(|(w, _)| w.clone())
}

async fn ensure_active_cycle(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
) -> Result<String, HttpError> {
    let existing: Option<(String,)> = sqlx::query_as(
        "SELECT id FROM \"OrderStockCycle\" \
         WHERE tenant_id = $1::uuid AND \"orderId\" = $2 AND status = 'ACTIVE' \
         LIMIT 1",
    )
    .bind(tid)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    if let Some((id,)) = existing {
        return Ok(id);
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO \"OrderStockCycle\" \
         (tenant_id, id, \"orderId\", status, \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, $2, $3, 'ACTIVE', (now() AT TIME ZONE 'UTC'), \
                 (now() AT TIME ZONE 'UTC'))",
    )
    .bind(tid)
    .bind(&id)
    .bind(order_id)
    .execute(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    Ok(id)
}

/// Node `reserveAllocatedInTx`: idempotent parent, bin
/// allocations oldest-first FOR UPDATE, reservedQuantity +=.
#[allow(clippy::too_many_arguments)]
async fn reserve_allocated(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
    cycle_id: &str,
    key: &PhysicalKey<'_>,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    quantity: i64,
) -> Result<(), HttpError> {
    let (parent, alloc, key_col) = key.tables();
    let parent_row: (String,) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"{parent}\" \
         (tenant_id, id, \"orderId\", \"{key_col}\", \"cycleId\", \"productId\", \
          \"variantId\", \"warehouseId\", quantity, status, \"updatedAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE',clock_timestamp()) \
         ON CONFLICT (\"{key_col}\", \"cycleId\") \
         DO UPDATE SET id = \"{parent}\".id \
         RETURNING id"
    )))
    .bind(tid)
    .bind(Uuid::new_v4().to_string())
    .bind(order_id)
    .bind(key.value())
    .bind(cycle_id)
    .bind(product_id)
    .bind(variant_id.filter(|s| !s.is_empty()))
    .bind(warehouse_id)
    .bind(quantity)
    .fetch_one(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    let existing: Vec<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT id FROM \"{alloc}\" \
         WHERE tenant_id = $1::uuid AND \"reservationId\" = $2 ORDER BY id ASC"
    )))
    .bind(tid)
    .bind(&parent_row.0)
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    if !existing.is_empty() {
        return Ok(());
    }
    let mut eligible: Vec<(String, Option<String>, i64, i64, String)> = sqlx::query_as(
        "SELECT id, \"binLocationId\", quantity::bigint, \
         \"reservedQuantity\"::bigint, \
         to_char(\"updatedAt\", 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM \"PhysicalInventory\" \
         WHERE tenant_id = $1::uuid AND \"productId\" = $2 \
           AND \"warehouseId\" = $3 \
           AND \"variantId\" IS NOT DISTINCT FROM $4 \
         ORDER BY id ASC FOR UPDATE",
    )
    .bind(tid)
    .bind(product_id)
    .bind(warehouse_id)
    .bind(variant_id.filter(|s| !s.is_empty()))
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    eligible.sort_by(|a, b| a.4.cmp(&b.4).then_with(|| a.0.cmp(&b.0)));
    let mut remaining = quantity;
    let mut planned: Vec<(String, Option<String>, i64)> = Vec::new();
    for (id, bin, qty, reserved, _) in &eligible {
        if remaining <= 0 {
            break;
        }
        let available = qty - reserved;
        if available <= 0 {
            continue;
        }
        let take = remaining.min(available);
        planned.push((id.clone(), bin.clone(), take));
        remaining -= take;
    }
    if remaining > 0 {
        return Err(bad(format!(
            "Insufficient physical stock for product {product_id}. \
             Requested: {quantity}, allocated: {}",
            quantity - remaining
        )));
    }
    for (pi_id, bin, take) in &planned {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO \"{alloc}\" \
             (tenant_id, id, \"reservationId\", \"physicalInventoryId\", \
              \"binLocationId\", quantity) \
             VALUES ($1::uuid,$2,$3,$4,$5,$6)"
        )))
        .bind(tid)
        .bind(Uuid::new_v4().to_string())
        .bind(&parent_row.0)
        .bind(pi_id)
        .bind(bin)
        .bind(take)
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
        sqlx::query(
            "UPDATE \"PhysicalInventory\" \
             SET \"reservedQuantity\" = \"reservedQuantity\" + $3, \
                 \"updatedAt\" = clock_timestamp() \
             WHERE tenant_id = $1::uuid AND id = $2",
        )
        .bind(tid)
        .bind(pi_id)
        .bind(take)
        .execute(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
    }
    Ok(())
}

/// Allocate one IC line at create (caller gates IM on).
/// Messages Node-exact: standalone vs combo (name set).
#[allow(clippy::too_many_arguments)]
pub(super) async fn reserve_physical(
    conn: &mut PgConnection,
    tid: &str,
    order_id: &str,
    key: PhysicalKey<'_>,
    product_id: &str,
    variant_id: Option<&str>,
    quantity: i64,
    combo_product_name: Option<&str>,
) -> Result<(), HttpError> {
    let product: Option<(Option<String>,)> = sqlx::query_as(
        "SELECT \"warehouseId\" FROM \"Product\" \
         WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
    )
    .bind(tid)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| HttpError::internal())?;
    let mut preferred = product.and_then(|p| p.0);
    if preferred.is_none() && combo_product_name.is_none() {
        // Standalone only: first physical row's warehouse
        // (Node reserveLineInTx; combo leg has no fallback).
        let first: Option<(String,)> = sqlx::query_as(
            "SELECT \"warehouseId\" FROM \"PhysicalInventory\" \
             WHERE tenant_id = $1::uuid AND \"productId\" = $2 \
               AND \"variantId\" IS NOT DISTINCT FROM $3 \
             ORDER BY id ASC LIMIT 1",
        )
        .bind(tid)
        .bind(product_id)
        .bind(variant_id.filter(|s| !s.is_empty()))
        .fetch_optional(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
        preferred = first.map(|r| r.0);
    }
    let cycle_id = ensure_active_cycle(conn, tid, order_id).await?;
    if let PhysicalKey::Item(item_id) = &key {
        // Node standalone: an existing reservation in this cycle
        // skips re-allocation (and its availability check).
        let existing: Option<(i32,)> = sqlx::query_as(
            "SELECT 1 FROM \"PhysicalReservation\" \
             WHERE tenant_id = $1::uuid AND \"orderId\" = $2 \
               AND status IN ('ACTIVE','CONSUMED') \
               AND \"orderItemId\" = $3 AND \"cycleId\" = $4 LIMIT 1",
        )
        .bind(tid)
        .bind(order_id)
        .bind(item_id)
        .bind(&cycle_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
        if existing.is_some() {
            return Ok(());
        }
    }
    let availability = physical_availability(conn, tid, product_id, variant_id).await?;
    if availability.row_count == 0 && combo_product_name.is_none() {
        return Err(bad(
            "Insufficient physical stock. No physical inventory record found.",
        ));
    }
    let chosen = choose_warehouse(&availability.by_warehouse, preferred.as_deref(), quantity)
        .ok_or_else(|| match combo_product_name {
            Some(name) => bad(format!(
                "Insufficient physical stock for \"{name}\" in combo. \
             Available: {}, needed: {quantity}.",
                availability.total_available
            )),
            None => bad(format!(
                "Insufficient physical stock. Available: {}, needed: {quantity}.",
                availability.total_available
            )),
        })?;
    reserve_allocated(
        conn, tid, order_id, &cycle_id, &key, product_id, variant_id, &chosen, quantity,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::{
        PhysicalKey, inventory_management_enabled, reserve_physical, should_allocate_physical,
    };

    #[test]
    fn allocate_only_inventory_controlled_with_im_on() {
        assert!(should_allocate_physical(Some("INVENTORY_CONTROLLED"), true));
        assert!(!should_allocate_physical(
            Some("INVENTORY_CONTROLLED"),
            false
        ));
        assert!(!should_allocate_physical(Some("MANAGED_STOCK"), true));
        assert!(!should_allocate_physical(Some("ALWAYS_IN_STOCK"), true));
        assert!(!should_allocate_physical(None, true));
    }

    /// Real-Postgres proof: IC checkout allocation (standalone +
    /// combo), Node-exact 400s on insufficient / missing physical
    /// stock, IM gate read. Before the fix leg 23 returned
    /// `HttpError::internal()` (500) for every IC line.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_inventory_controlled_order_create_allocation() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("ic_alloc_{}", uuid::Uuid::new_v4().simple());
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        let tid = "11111111-1111-1111-1111-111111111111";
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TABLE \"SystemSetting\" (tenant_id uuid, key text, value text)".into(),
            "CREATE TABLE \"Product\" (tenant_id uuid, id text, \"warehouseId\" text)".into(),
            "CREATE TABLE \"PhysicalInventory\" (tenant_id uuid, id text, \
             \"productId\" text, \"variantId\" text, \"warehouseId\" text, \
             \"binLocationId\" text, quantity integer, \
             \"reservedQuantity\" integer, \"updatedAt\" timestamptz)"
                .into(),
            "CREATE TABLE \"OrderStockCycle\" (tenant_id uuid, id text, \
             \"orderId\" text, status text, \"createdAt\" timestamptz, \
             \"updatedAt\" timestamptz)"
                .into(),
            "CREATE TABLE \"PhysicalReservation\" (tenant_id uuid, id text, \
             \"orderId\" text, \"orderItemId\" text, \"cycleId\" text, \
             \"productId\" text, \"variantId\" text, \"warehouseId\" text, \
             quantity integer, status text, \"updatedAt\" timestamptz, \
             UNIQUE (\"orderItemId\", \"cycleId\"))"
                .into(),
            "CREATE TABLE \"PhysicalReservationAllocation\" (tenant_id uuid, \
             id text, \"reservationId\" text, \"physicalInventoryId\" text, \
             \"binLocationId\" text, quantity integer)"
                .into(),
            "CREATE TABLE \"ComboComponentPhysicalReservation\" (tenant_id uuid, \
             id text, \"orderId\" text, \"componentId\" text, \"cycleId\" text, \
             \"productId\" text, \"variantId\" text, \"warehouseId\" text, \
             quantity integer, status text, \"updatedAt\" timestamptz, \
             UNIQUE (\"componentId\", \"cycleId\"))"
                .into(),
            "CREATE TABLE \"ComboComponentPhysicalReservationAllocation\" \
             (tenant_id uuid, id text, \"reservationId\" text, \
             \"physicalInventoryId\" text, \"binLocationId\" text, \
             quantity integer)"
                .into(),
            // p1: preferred wh1, split bins avail 1 (oldest) + 3.
            // p2: no physical record. p3: combo component, wh2 avail 4.
            format!(
                "INSERT INTO \"Product\" VALUES \
                 ('{tid}','p1','wh1'),('{tid}','p2',NULL),('{tid}','p3','wh2')"
            ),
            format!(
                "INSERT INTO \"PhysicalInventory\" VALUES \
                 ('{tid}','pi1','p1',NULL,'wh1','bin1',2,1,'2026-01-01T00:00:00Z'),\
                 ('{tid}','pi2','p1',NULL,'wh1','bin2',3,0,'2026-01-02T00:00:00Z'),\
                 ('{tid}','pi3','p1',NULL,'wh2',NULL,10,0,'2026-01-01T00:00:00Z'),\
                 ('{tid}','pi4','p3',NULL,'wh2',NULL,4,0,'2026-01-01T00:00:00Z')"
            ),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }

        // IM gate: absent setting = off, 'true' = on.
        assert!(
            !inventory_management_enabled(&mut conn, tid)
                .await
                .expect("im off")
        );
        sqlx::query("INSERT INTO \"SystemSetting\" VALUES ($1::uuid,'inventory_enabled','true')")
            .bind(tid)
            .execute(&mut conn)
            .await
            .expect("im on insert");
        assert!(
            inventory_management_enabled(&mut conn, tid)
                .await
                .expect("im on")
        );

        // Standalone IC line qty 3: preferred wh1, oldest bin first
        // (pi1 avail 1, then pi2 avail 3 -> take 2).
        reserve_physical(
            &mut conn,
            tid,
            "order1",
            PhysicalKey::Item("item1"),
            "p1",
            None,
            3,
            None,
        )
        .await
        .expect("standalone allocation");
        let res: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT \"warehouseId\", status, quantity::bigint \
             FROM \"PhysicalReservation\" WHERE \"orderItemId\"='item1'",
        )
        .fetch_all(&mut conn)
        .await
        .expect("reservation row");
        assert_eq!(res, vec![("wh1".into(), "ACTIVE".into(), 3)]);
        let allocs: Vec<(String, i64)> = sqlx::query_as(
            "SELECT \"physicalInventoryId\", quantity::bigint \
             FROM \"PhysicalReservationAllocation\" ORDER BY \"physicalInventoryId\"",
        )
        .fetch_all(&mut conn)
        .await
        .expect("allocations");
        assert_eq!(allocs, vec![("pi1".into(), 1), ("pi2".into(), 2)]);
        let reserved: Vec<(String, i64)> = sqlx::query_as(
            "SELECT id, \"reservedQuantity\"::bigint FROM \"PhysicalInventory\" \
             ORDER BY id",
        )
        .fetch_all(&mut conn)
        .await
        .expect("reserved quantities");
        assert_eq!(
            reserved,
            vec![
                ("pi1".into(), 2),
                ("pi2".into(), 2),
                ("pi3".into(), 0),
                ("pi4".into(), 0),
            ]
        );

        // Insufficient (avail now wh1 1 + wh2 10 = 11, no single
        // warehouse holds 12): Node 400, not 500.
        let err = reserve_physical(
            &mut conn,
            tid,
            "order1",
            PhysicalKey::Item("item2"),
            "p1",
            None,
            12,
            None,
        )
        .await
        .expect_err("insufficient must error");
        assert_eq!(err.status, 400);
        assert_eq!(
            err.message,
            serde_json::json!("Insufficient physical stock. Available: 11, needed: 12.")
        );

        // No physical record at all: Node 400.
        let err = reserve_physical(
            &mut conn,
            tid,
            "order1",
            PhysicalKey::Item("item3"),
            "p2",
            None,
            1,
            None,
        )
        .await
        .expect_err("no record must error");
        assert_eq!(err.status, 400);
        assert_eq!(
            err.message,
            serde_json::json!("Insufficient physical stock. No physical inventory record found.")
        );

        // Combo component IC line: combo reservation tables.
        reserve_physical(
            &mut conn,
            tid,
            "order1",
            PhysicalKey::ComboComponent("snap1"),
            "p3",
            None,
            4,
            Some("Combo Part"),
        )
        .await
        .expect("combo allocation");
        let combo_res: Vec<(String, i64)> = sqlx::query_as(
            "SELECT \"warehouseId\", quantity::bigint \
             FROM \"ComboComponentPhysicalReservation\" \
             WHERE \"componentId\"='snap1'",
        )
        .fetch_all(&mut conn)
        .await
        .expect("combo reservation row");
        assert_eq!(combo_res, vec![("wh2".into(), 4)]);

        // Combo insufficient: Node combo message with product name.
        let err = reserve_physical(
            &mut conn,
            tid,
            "order1",
            PhysicalKey::ComboComponent("snap2"),
            "p3",
            None,
            1,
            Some("Combo Part"),
        )
        .await
        .expect_err("combo insufficient must error");
        assert_eq!(err.status, 400);
        assert_eq!(
            err.message,
            serde_json::json!(
                "Insufficient physical stock for \"Combo Part\" in combo. Available: 0, needed: 1."
            )
        );

        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&mut conn)
            .await
            .expect("cleanup");
    }
}
