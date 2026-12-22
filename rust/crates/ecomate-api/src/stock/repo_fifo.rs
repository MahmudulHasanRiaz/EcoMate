//! Costing FIFO legs (Node stock-write claimFifoInTx verbatim SQL,
//! tenant_id=$1::uuid). unitCost stays exact text end to end.
use super::dto::ApiError;
use super::repo;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) struct Consumed {
    pub lot_id: String,
    pub quantity: i64,
    pub unit_cost: String,
}
pub(super) struct Shortfall {
    pub api: ApiError,
    pub shortfall: i64,
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn consume_fifo(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    quantity: i64,
    typ: &str,
    reference_type: &str,
    reference_id: &str,
    allow_shortfall: bool,
) -> Result<Vec<Consumed>, Shortfall> {
    let mut consumed: Vec<Consumed> = Vec::new();
    let mut remaining = quantity;
    if remaining <= 0 {
        return Ok(consumed);
    }
    let variant_pred = if variant_id.is_some() {
        "\"variantId\"=$3"
    } else {
        "\"variantId\" IS NULL"
    };
    let (p_wh, p_qty, p_type, p_rt, p_ri) = if variant_id.is_some() {
        (4, 5, 6, 7, 8)
    } else {
        (3, 4, 5, 6, 7)
    };
    let sql = format!(
        r#"WITH candidates AS (
             SELECT id,"remainingQty","unitCost","receivedAt","createdAt",
                    (SUM("remainingQty") OVER (ORDER BY "receivedAt","createdAt",id)
                     - "remainingQty") AS before_qty
             FROM (SELECT id,"remainingQty","unitCost","receivedAt","createdAt"
                   FROM "CostingLot"
                   WHERE tenant_id=$1::uuid AND "productId"=$2 AND {variant_pred}
                     AND "warehouseId"=${p_wh} AND "remainingQty">0
                   ORDER BY "receivedAt","createdAt",id LIMIT 128) oldest),
           needed AS (SELECT * FROM candidates WHERE before_qty<${p_qty}),
           locked AS (
             SELECT n.id,l."remainingQty" AS fresh_qty,n."unitCost",n."receivedAt",n."createdAt"
             FROM needed n JOIN "CostingLot" l ON l.id=n.id AND l.tenant_id=$1::uuid
             ORDER BY n."receivedAt",n."createdAt",n.id FOR UPDATE OF l),
           claims AS (
             SELECT id,"unitCost","receivedAt","createdAt",
                    LEAST(fresh_qty,
                      ${p_qty} - (SUM(fresh_qty) OVER
                        (ORDER BY "receivedAt","createdAt",id) - fresh_qty))::int AS qty
             FROM locked),
           live AS (SELECT * FROM claims WHERE qty>0),
           updated AS (
             UPDATE "CostingLot" AS l SET "remainingQty"=l."remainingQty"-c.qty
             FROM live c
             WHERE l.tenant_id=$1::uuid AND l.id=c.id AND l."remainingQty">=c.qty
             RETURNING l.id),
           inserted AS (
             INSERT INTO "CostingLotConsumption"
               (tenant_id,id,"costingLotId",type,quantity,"unitCost","referenceType","referenceId")
             SELECT $1::uuid,gen_random_uuid()::text,c.id,
                    ${p_type}::"CostingLotConsumptionType",c.qty,c."unitCost",
                    ${p_rt},${p_ri}
             FROM live c JOIN updated u ON u.id=c.id
             RETURNING "costingLotId")
           SELECT c.id AS "lotId",c.qty AS quantity,c."unitCost"::text AS "unitCost",
                  n.needed_count
           FROM (SELECT count(*)::int AS needed_count FROM needed) n
           LEFT JOIN live c ON true
           LEFT JOIN updated u ON u.id=c.id
           WHERE c.id IS NULL OR u.id IS NOT NULL
           ORDER BY c."receivedAt",c."createdAt",c.id"#
    );
    for _ in 0..1000 {
        if remaining <= 0 {
            break;
        }
        let mut query = sqlx::query_as::<_, (Option<String>, Option<i64>, Option<String>, i64)>(
            sqlx::AssertSqlSafe(sql.as_str()),
        )
        .bind(t)
        .bind(product_id);
        if let Some(vid) = variant_id {
            query = query.bind(vid);
        }
        let rows = query
            .bind(warehouse_id)
            .bind(remaining)
            .bind(typ)
            .bind(reference_type)
            .bind(reference_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| Shortfall {
                api: repo::db_err(e),
                shortfall: remaining,
            })?;
        let claimed: Vec<_> = rows.iter().filter(|r| r.0.is_some()).collect();
        if claimed.is_empty() {
            if rows.first().is_none_or(|r| r.3 == 0) {
                break;
            }
            continue;
        }
        for (lot_id, qty, unit_cost, _) in claimed {
            let qty = qty.unwrap_or(0);
            consumed.push(Consumed {
                lot_id: lot_id.clone().unwrap_or_default(),
                quantity: qty,
                unit_cost: unit_cost.clone().unwrap_or_default(),
            });
            remaining -= qty;
        }
    }
    if remaining > 0 && !allow_shortfall {
        let done = quantity - remaining;
        return Err(Shortfall {
            shortfall: remaining,
            api: ApiError::bad(format!(
                "Insufficient costing lots for product {product_id}{} at warehouse \
                 {warehouse_id}: requested {quantity}, costed {done}, {remaining} unit(s) \
                 have no cost basis. Reference {reference_type}:{reference_id}. \
                 Receive or re-cost the missing quantity before moving stock.",
                variant_id
                    .map(|v| format!(" variant {v}"))
                    .unwrap_or_default()
            )),
        });
    }
    Ok(consumed)
}

pub(super) async fn create_adjustment_lot(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    quantity: i64,
    unit_cost: &str,
) -> Result<(), ApiError> {
    let lot_number = format!(
        "ADJ-{}-{}",
        repo::now_millis(),
        &Uuid::new_v4().simple().to_string()[..6]
    );
    sqlx::query(
        r#"INSERT INTO "CostingLot"
           (tenant_id,id,"productId","variantId","warehouseId","lotNumber",
            "unitCost","totalCost",quantity,"remainingQty","receivedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::numeric,$8::numeric,$9,$9,clock_timestamp())"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(product_id)
    .bind(variant_id)
    .bind(warehouse_id)
    .bind(lot_number)
    .bind(repo::exact_unit_cost(unit_cost))
    .bind(repo::exact_total_cost(unit_cost, quantity))
    .bind(quantity)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

pub(super) async fn deduct_adjustment_lots(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: Option<&str>,
    warehouse_id: &str,
    quantity: i64,
) -> Result<(), ApiError> {
    let reference_id = format!("ADJ-{}", repo::now_millis());
    consume_fifo(
        conn,
        t,
        product_id,
        variant_id,
        warehouse_id,
        quantity.abs(),
        "ADJUSTMENT",
        "ADJUSTMENT",
        &reference_id,
        true,
    )
    .await
    .map(|_| ())
    .map_err(|s| s.api)
}
