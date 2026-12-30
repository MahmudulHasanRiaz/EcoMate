//! Stock write legs (Node stock-write-drizzle.repository.ts *InTx,
//! single-target forms used by inventory closures). All SQL carries
//! tenant_id=$1::uuid; callers own the with_tenant transaction.
use super::dto::ApiError;
use super::repo;
use sqlx::PgConnection;
use uuid::Uuid;

const DESTRUCTIVE_RATIO: f64 = 0.9;

pub(super) fn assert_not_destructive_managed(
    item_name: &str,
    on_hand: i64,
    reserved: i64,
    removal: i64,
    confirmed: bool,
) -> Result<(), ApiError> {
    if removal <= 0 || confirmed {
        return Ok(());
    }
    let available = on_hand - reserved;
    if available > 0 && (removal as f64 / available as f64) < DESTRUCTIVE_RATIO {
        return Ok(());
    }
    if available <= 0 {
        return Err(ApiError::coded(
            "DESTRUCTIVE_ADJUSTMENT",
            format!(
                "This adjustment would remove {removal} from \"{item_name}\", which has no \
                 available stock ({on_hand} on hand, {reserved} reserved). \
                 Re-submit with confirmDestructive=true if this is intentional."
            ),
        ));
    }
    Err(ApiError::coded(
        "DESTRUCTIVE_ADJUSTMENT",
        format!(
            "This adjustment would remove {removal} of {available} available for \
             \"{item_name}\" ({}%). Re-submit with confirmDestructive=true if this is intentional.",
            (removal as f64 / available as f64 * 100.0).round() as i64
        ),
    ))
}

pub(super) async fn assert_not_destructive_physical(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    removal: i64,
    confirmed: bool,
) -> Result<(), ApiError> {
    if removal <= 0 || confirmed {
        return Ok(());
    }
    let rows: Vec<(i64, i64)> = sqlx::query_as(
        r#"SELECT quantity::bigint,"reservedQuantity"::bigint FROM "PhysicalInventory"
           WHERE tenant_id=$1::uuid AND "productId"=$2
             AND ($3::text IS NULL OR "variantId"=$3) AND "warehouseId"=$4
           ORDER BY id ASC FOR UPDATE"#,
    )
    .bind(t)
    .bind(product_id)
    .bind(variant_id)
    .bind(warehouse_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let total: i64 = rows.iter().map(|r| r.0).sum();
    let reserved: i64 = rows.iter().map(|r| r.1).sum();
    let available = total - reserved;
    if available > 0 && (removal as f64 / available as f64) < DESTRUCTIVE_RATIO {
        return Ok(());
    }
    if available <= 0 {
        return Err(ApiError::coded(
            "DESTRUCTIVE_ADJUSTMENT",
            format!(
                "This adjustment would remove {removal} from a location with no available \
                 stock ({total} on hand, {reserved} reserved). \
                 Re-submit with confirmDestructive=true if this is intentional."
            ),
        ));
    }
    Err(ApiError::coded(
        "DESTRUCTIVE_ADJUSTMENT",
        format!(
            "This adjustment would remove {removal} of {available} available at this \
             location ({}%). Re-submit with confirmDestructive=true if this is intentional.",
            (removal as f64 / available as f64 * 100.0).round() as i64
        ),
    ))
}

pub(crate) struct ManagedOp<'a> {
    pub product_id: &'a str,
    pub variant_id: Option<&'a str>,
    pub qty: i64,
    pub reference: String,
    pub performed_by: Option<&'a str>,
    pub ledger_type: &'a str,
}

/// operateManagedInTx for add/scrap/release, one target.
pub(crate) async fn operate_managed(
    conn: &mut PgConnection,
    t: Uuid,
    op: &str,
    p: &ManagedOp<'_>,
) -> Result<(), ApiError> {
    // Lock order: products then variants, id order (Node lockRowsInTx).
    sqlx::query(r#"SELECT id FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE"#)
        .bind(t)
        .bind(p.product_id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    if let Some(vid) = p.variant_id {
        sqlx::query(
            r#"SELECT id FROM "ProductVariant" WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE"#,
        )
        .bind(t)
        .bind(vid)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    let product: Option<(String, bool, Option<String>, i64, i64)> = sqlx::query_as(
        r#"SELECT type::text,"manageStock","availabilityMode"::text,stock::bigint,"reservedStock"::bigint
           FROM "Product" WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(p.product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let variant: Option<(i64, i64)> = match p.variant_id {
        Some(vid) => sqlx::query_as(
            r#"SELECT stock::bigint,"reservedStock"::bigint FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?,
        None => None,
    };
    let (field, decrement) = match op {
        "add" => ("stock", false),
        "scrap" => ("stock", true),
        _ => ("reservedStock", true), // release
    };
    let avail = |on: i64, res: i64| -> i64 {
        if field == "reservedStock" {
            res
        } else if op == "scrap" {
            on - res // guardAgainstReserved
        } else {
            on
        }
    };
    // Atomic conditional guard mirroring the decrement checks
    // below: scrap only when stock - reservedStock >= qty,
    // release only when reservedStock >= qty; add is unguarded.
    // The DB makes the final decision, not the earlier read.
    let cond: Option<&'static str> = if !decrement {
        None
    } else if field == "reservedStock" {
        Some(r#"r."reservedStock" >= $3"#)
    } else {
        Some(r#"r.stock - r."reservedStock" >= $3"#)
    };
    let adjust = |table: &'static str, id: String, qty: i64| {
        let sign = if decrement { "-" } else { "+" };
        let cond_sql = cond.map(|c| format!(" AND {c}")).unwrap_or_default();
        let sql = format!(
            r#"UPDATE "{table}" AS r SET "{field}"=r."{field}" {sign} $3,
               "updatedAt"=clock_timestamp() WHERE r.tenant_id=$1::uuid AND r.id=$2{cond_sql}"#
        );
        (sql, id, qty)
    };
    if let Some(vid) = p.variant_id {
        let (von, vres) =
            variant.ok_or_else(|| ApiError::bad(format!("Variant {vid} not found")))?;
        let Some((ptype, manage, mode, pon, pres)) = &product else {
            return finish_managed(conn, t, op, p, false).await;
        };
        if !matches!(mode.as_deref(), Some("MANAGED_STOCK") | None) {
            return finish_managed(conn, t, op, p, false).await;
        }
        let a = avail(von, vres);
        if decrement && a < p.qty {
            return Err(ApiError::bad(format!(
                "Insufficient stock variant {vid}. Available: {a}, needed: {}.",
                p.qty
            )));
        }
        let (sql, id, qty) = adjust("ProductVariant", vid.to_string(), p.qty);
        let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(id)
            .bind(qty)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        if cond.is_some() && done.rows_affected() == 0 {
            return Err(ApiError::bad(format!(
                "Insufficient stock variant {vid}. Available: {a}, needed: {}.",
                p.qty
            )));
        }
        if *manage && ptype == "simple" {
            let pa = avail(*pon, *pres);
            if decrement && pa < p.qty {
                return Err(ApiError::bad(format!(
                    "Insufficient stock product {}. Available: {pa}, needed: {}.",
                    p.product_id, p.qty
                )));
            }
            let (sql, id, qty) = adjust("Product", p.product_id.to_string(), p.qty);
            let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(id)
                .bind(qty)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            if cond.is_some() && done.rows_affected() == 0 {
                return Err(ApiError::bad(format!(
                    "Insufficient stock product {}. Available: {pa}, needed: {}.",
                    p.product_id, p.qty
                )));
            }
        }
    } else {
        let Some((_, manage, mode, pon, pres)) = &product else {
            return Err(ApiError::bad(format!("Product {} not found", p.product_id)));
        };
        if !matches!(mode.as_deref(), Some("MANAGED_STOCK") | None) {
            return finish_managed(conn, t, op, p, false).await;
        }
        if decrement && !manage {
            return finish_managed(conn, t, op, p, false).await;
        }
        let a = avail(*pon, *pres);
        if decrement && a < p.qty {
            return Err(ApiError::bad(format!(
                "Insufficient stock product {}. Available: {a}, needed: {}.",
                p.product_id, p.qty
            )));
        }
        let (sql, id, qty) = adjust("Product", p.product_id.to_string(), p.qty);
        let done = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(id)
            .bind(qty)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        if cond.is_some() && done.rows_affected() == 0 {
            return Err(ApiError::bad(format!(
                "Insufficient stock product {}. Available: {a}, needed: {}.",
                p.product_id, p.qty
            )));
        }
    }
    finish_managed(conn, t, op, p, true).await
}

async fn finish_managed(
    conn: &mut PgConnection,
    t: Uuid,
    op: &str,
    p: &ManagedOp<'_>,
    moved: bool,
) -> Result<(), ApiError> {
    if !moved {
        return Ok(());
    }
    let (log_type, log_qty, reason) = match op {
        "add" => (
            if p.reference.starts_with("GRN-") || p.reference.starts_with("PO-") {
                "purchase_receive"
            } else {
                "manual_adjustment"
            },
            p.qty,
            format!("Added via {}", p.reference),
        ),
        "scrap" => ("scrap", -p.qty, format!("Scrapped: {}", p.reference)),
        _ => ("release", p.qty, format!("Released for {}", p.reference)),
    };
    sqlx::query(
        r#"INSERT INTO "InventoryLog" (tenant_id,id,"productId","variantId",quantity,type,reason,"performedBy")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8)"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(p.product_id)
    .bind(p.variant_id)
    .bind(log_qty)
    .bind(log_type)
    .bind(&reason)
    .bind(p.performed_by)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    // Current stock/reserved after the move (variant row when present).
    let (cur_stock, cur_res): (i64, i64) = match p.variant_id {
        Some(vid) => sqlx::query_as(
            r#"SELECT stock::bigint,"reservedStock"::bigint FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?
        .unwrap_or((0, 0)),
        None => sqlx::query_as(
            r#"SELECT stock::bigint,"reservedStock"::bigint FROM "Product"
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(p.product_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?
        .unwrap_or((0, 0)),
    };
    if op == "release" {
        // reserveReleaseLedger: ORDER reference resolved from ORD-… in ref.
        let order_id: Option<String> = match find_order_display(&p.reference) {
            Some(disp) => sqlx::query_as::<_, (String,)>(
                r#"SELECT id FROM "Order" WHERE tenant_id=$1::uuid AND "displayId"=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(disp)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?
            .map(|r| r.0),
            None => None,
        };
        sqlx::query(
            r#"INSERT INTO "ManagedStockLedger"
               (tenant_id,id,"productId","variantId","comboId",quantity,direction,type,
                "stockBefore","stockAfter","reservedBefore","reservedAfter",
                "referenceType","referenceId","performedById",note)
               VALUES ($1::uuid,$2,$3,$4,NULL,$5,'IN'::"MovementDirection",
                       $6::"ManagedStockMovementType",$7,$7,$8,$9,
                       'ORDER'::"ReferenceEntity",$10,$11,$12)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(p.product_id)
        .bind(p.variant_id)
        .bind(p.qty)
        .bind(p.ledger_type)
        .bind(cur_stock)
        .bind(cur_res - p.qty)
        .bind(cur_res)
        .bind(order_id)
        .bind(p.performed_by.unwrap_or("system"))
        .bind(format!("Released for {}", p.reference))
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    } else {
        let direction = if op == "add" { "IN" } else { "OUT" };
        let stock_before = if op == "add" {
            cur_stock - p.qty
        } else {
            cur_stock + p.qty
        };
        sqlx::query(
            r#"INSERT INTO "ManagedStockLedger"
               (tenant_id,id,"productId","variantId","comboId",quantity,direction,type,
                "stockBefore","stockAfter","reservedBefore","reservedAfter",
                "referenceType","referenceId",reason,"performedById")
               VALUES ($1::uuid,$2,$3,$4,NULL,$5,$6::"MovementDirection",
                       $7::"ManagedStockMovementType",$8,$9,$10,$10,
                       'MANUAL'::"ReferenceEntity",$11,$12,$13)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(p.product_id)
        .bind(p.variant_id)
        .bind(p.qty)
        .bind(direction)
        .bind(p.ledger_type)
        .bind(stock_before)
        .bind(cur_stock)
        .bind(cur_res)
        .bind(&p.reference)
        .bind(&reason)
        .bind(p.performed_by)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    Ok(())
}

fn find_order_display(reference: &str) -> Option<String> {
    let bytes = reference.as_bytes();
    for i in 0..bytes.len().saturating_sub(14) {
        let s = &reference[i..i + 15];
        if s.starts_with("ORD-")
            && s[4..10].chars().all(|c| c.is_ascii_digit())
            && &s[10..11] == "-"
            && s[11..15].chars().all(|c| c.is_ascii_digit())
        {
            return Some(s.to_string());
        }
    }
    None
}
