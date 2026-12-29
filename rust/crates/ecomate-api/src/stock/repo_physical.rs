//! operatePhysicalInTx single-target leg (Node stock-write).
use super::dto::ApiError;
use super::repo;
use sqlx::PgConnection;
use uuid::Uuid;

pub(crate) struct PhysicalOp<'a> {
    pub product_id: &'a str,
    pub variant_id: Option<&'a str>,
    pub warehouse_id: &'a str,
    /// Signed for add (negative = deduct); positive otherwise.
    pub qty: i64,
    pub bin_location_id: Option<&'a str>,
    pub reference: String,
    pub performed_by: Option<&'a str>,
    pub ledger_type: Option<&'a str>,
    pub unit_cost: Option<String>,
    pub consumes_reservation: bool,
}

struct Snapshot {
    before_qty: i64,
    before_res: i64,
    after_qty: i64,
    after_res: i64,
}

async fn apply_physical(
    conn: &mut PgConnection,
    t: Uuid,
    p: &PhysicalOp<'_>,
    qty: i64,
    decrement: bool,
    field: &str,
) -> Result<Snapshot, ApiError> {
    let base = r#"SELECT id,quantity::bigint,"reservedQuantity"::bigint FROM "PhysicalInventory"
                  WHERE tenant_id=$1::uuid AND "productId"=$2
                    AND "variantId" IS NOT DISTINCT FROM $3 AND "warehouseId"=$4"#;
    let existing: Option<(String, i64, i64)> = if decrement && p.bin_location_id.is_none() {
        let first: Option<(String, i64, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(
            format!("{base} AND quantity>0 ORDER BY id ASC LIMIT 1").as_str(),
        ))
        .bind(t)
        .bind(p.product_id)
        .bind(p.variant_id)
        .bind(p.warehouse_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        match first {
            Some(r) => Some(r),
            None => sqlx::query_as(sqlx::AssertSqlSafe(
                format!("{base} AND \"binLocationId\" IS NULL ORDER BY id ASC LIMIT 1").as_str(),
            ))
            .bind(t)
            .bind(p.product_id)
            .bind(p.variant_id)
            .bind(p.warehouse_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?,
        }
    } else {
        sqlx::query_as(sqlx::AssertSqlSafe(
            format!("{base} AND \"binLocationId\" IS NOT DISTINCT FROM $5 ORDER BY id ASC LIMIT 1")
                .as_str(),
        ))
        .bind(t)
        .bind(p.product_id)
        .bind(p.variant_id)
        .bind(p.warehouse_id)
        .bind(p.bin_location_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?
    };
    let no_record = || {
        ApiError::bad(format!(
            "No physical inventory record for product {}{} in warehouse {}{}",
            p.product_id,
            p.variant_id
                .map(|v| format!(" variant {v}"))
                .unwrap_or_default(),
            p.warehouse_id,
            p.bin_location_id
                .map(|b| format!(" bin {b}"))
                .unwrap_or_default()
        ))
    };
    match existing {
        None => {
            if decrement || field == "reservedQuantity" {
                return Err(no_record());
            }
            sqlx::query(
                r#"INSERT INTO "PhysicalInventory"
                   (tenant_id,id,"productId","variantId","warehouseId","binLocationId",
                    quantity,"reservedQuantity","updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,0,clock_timestamp())"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(p.product_id)
            .bind(p.variant_id)
            .bind(p.warehouse_id)
            .bind(p.bin_location_id)
            .bind(qty)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok(Snapshot {
                before_qty: 0,
                before_res: 0,
                after_qty: qty,
                after_res: 0,
            })
        }
        Some((id, before_qty, before_res)) => {
            if decrement {
                let sql = format!(
                    r#"UPDATE "PhysicalInventory" AS pi
                       SET "{field}"=pi."{field}"-$4,"updatedAt"=clock_timestamp()
                       WHERE pi.tenant_id=$1::uuid AND pi.id=$2 AND pi."{field}">=$3
                       RETURNING pi.id"#
                );
                let claimed: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&id)
                    .bind(qty)
                    .bind(qty)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                if claimed.is_none() {
                    let avail = if field == "quantity" {
                        before_qty
                    } else {
                        before_res
                    };
                    return Err(ApiError::conflict(format!(
                        "Insufficient physical stock for product {}{} in warehouse {}{}. \
                         Tried to remove {qty}, only {avail} available. \
                         Another stock movement consumed it first — retry.",
                        p.product_id,
                        p.variant_id
                            .map(|v| format!(" variant {v}"))
                            .unwrap_or_default(),
                        p.warehouse_id,
                        p.bin_location_id
                            .map(|b| format!(" bin {b}"))
                            .unwrap_or_default()
                    )));
                }
            } else {
                let sql = format!(
                    r#"UPDATE "PhysicalInventory" AS pi
                       SET "{field}"=pi."{field}"+$3,"updatedAt"=clock_timestamp()
                       WHERE pi.tenant_id=$1::uuid AND pi.id=$2"#
                );
                sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&id)
                    .bind(qty)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            }
            let delta = if decrement { -qty } else { qty };
            Ok(Snapshot {
                before_qty,
                before_res,
                after_qty: if field == "quantity" {
                    before_qty + delta
                } else {
                    before_qty
                },
                after_res: if field == "reservedQuantity" {
                    before_res + delta
                } else {
                    before_res
                },
            })
        }
    }
}

/// operatePhysicalInTx: add (signed), deduct, release. One target.
pub(crate) async fn operate_physical(
    conn: &mut PgConnection,
    t: Uuid,
    op: &str,
    p: &PhysicalOp<'_>,
) -> Result<(), ApiError> {
    let mode: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "availabilityMode"::text FROM "Product"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(p.product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    match mode.and_then(|m| m.0).as_deref() {
        Some("ALWAYS_IN_STOCK") => {
            return Err(ApiError::bad(
                "Product is always in stock — no physical adjustments allowed",
            ));
        }
        Some("ALWAYS_OUT_OF_STOCK") => {
            return Err(ApiError::bad(
                "Product is always out of stock — no physical adjustments allowed",
            ));
        }
        _ => {}
    }
    let negative = p.qty < 0;
    let qty = p.qty.abs();
    let effective = if negative && op == "add" {
        "deduct"
    } else {
        op
    };
    let (snap, direction, default_type) = match effective {
        "release" => (
            apply_physical(conn, t, p, qty, true, "reservedQuantity").await?,
            "IN",
            "RELEASE",
        ),
        "deduct" => {
            let mut snap = apply_physical(conn, t, p, qty, true, "quantity").await?;
            if p.consumes_reservation {
                let res = apply_physical(conn, t, p, qty, true, "reservedQuantity").await?;
                snap.after_res = res.after_res;
            }
            (
                snap,
                "OUT",
                if negative {
                    "PHYSICAL_ADJUSTMENT"
                } else {
                    "DEDUCTION"
                },
            )
        }
        _ => {
            let snap = apply_physical(conn, t, p, qty, false, "quantity").await?;
            if let (Some(bin), Some(vid)) = (p.bin_location_id, p.variant_id) {
                sqlx::query(
                    r#"UPDATE "ProductVariant" AS v SET "binLocationId"=$3,
                       "updatedAt"=clock_timestamp()
                       WHERE v.tenant_id=$1::uuid AND v.id=$2"#,
                )
                .bind(t)
                .bind(vid)
                .bind(bin)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            (snap, "IN", "ADD")
        }
    };
    sqlx::query(
        r#"INSERT INTO "PhysicalInventoryLedger"
           (tenant_id,id,"productId","variantId","warehouseId",quantity,direction,
            "stockBefore","stockAfter","reservedBefore","reservedAfter",type,reason,
            "performedBy","unitCost")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::"MovementDirection",$8,$9,$10,$11,$12,$13,$14,$15::numeric)"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(p.product_id)
    .bind(p.variant_id)
    .bind(p.warehouse_id)
    .bind(qty)
    .bind(direction)
    .bind(snap.before_qty)
    .bind(snap.after_qty)
    .bind(snap.before_res)
    .bind(snap.after_res)
    .bind(p.ledger_type.unwrap_or(default_type))
    .bind(&p.reference)
    .bind(p.performed_by)
    .bind(p.unit_cost.as_deref().map(repo::exact_unit_cost))
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}
