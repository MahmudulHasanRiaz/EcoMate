//! transfer / approve / reject closures (Node inventory-write).
use super::dto::ApiError;
use super::handlers_transfers::{TRANSFER_JOINS, TRANSFER_JSON, enrich_transfers};
use super::repo;
use super::repo_fifo;
use super::repo_physical::{PhysicalOp, operate_physical};
use ecomate_db::{DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) struct TransferInput {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub source: String,
    pub destination: String,
    pub quantity: i64,
    pub notes: Option<String>,
    pub source_bin: Option<String>,
    pub destination_bin: Option<String>,
    pub idempotency_key: String,
    pub performed_by: String,
}
struct TransferErr {
    api: ApiError,
    /// FIFO shortfall: header already stamped PARTIAL in-tx; standalone
    /// transfer commits it, approve rolls it back (Node parity).
    partial: bool,
}
impl From<ApiError> for TransferErr {
    fn from(api: ApiError) -> Self {
        Self {
            api,
            partial: false,
        }
    }
}

/// Standalone transfer: PARTIAL closeout commits, then shortfall
/// surfaces; same-key unique race returns the winner.
pub(super) async fn transfer(db: &DbPool, t: Uuid, dto: TransferInput) -> Result<Value, ApiError> {
    let key = dto.idempotency_key.clone();
    let dto = std::sync::Arc::new(dto);
    let result = with_tenant(db, t, TxOptions::default(), |conn| {
        let dto = dto.clone();
        Box::pin(async move {
            match transfer_in_tx(conn, t, &dto).await {
                Ok(v) => Ok(v),
                Err(e) if e.partial => Ok(json!({"__partialError": e.api.message()})),
                Err(e) => Err(e.api),
            }
        })
    })
    .await;
    match result {
        Ok(v) => {
            if let Some(msg) = v["__partialError"].as_str() {
                Err(ApiError::bad(msg.to_string()))
            } else {
                Ok(v)
            }
        }
        Err(e) if e.db_code.as_deref() == Some("23505") => {
            let winner = with_tenant(db, t, TxOptions::default(), |conn| {
                let key = key.clone();
                Box::pin(async move {
                    let sql = format!(
                        r#"SELECT {TRANSFER_JSON} FROM "StockTransfer" t {TRANSFER_JOINS}
                           WHERE t.tenant_id=$1::uuid AND t."idempotencyKey"=$2 LIMIT 1"#
                    );
                    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(t)
                        .bind(&key)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(row.map(|r| r.0))
                })
            })
            .await?;
            // Winner shape is the raw header row (Node mapTransfer);
            // warehouse joins are extra keys, dropped here.
            match winner {
                Some(mut w) => {
                    if let Some(o) = w.as_object_mut() {
                        o.remove("sourceWarehouse");
                        o.remove("destWarehouse");
                    }
                    Ok(w)
                }
                None => Err(e),
            }
        }
        Err(e) => Err(e),
    }
}

async fn transfer_in_tx(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &TransferInput,
) -> Result<Value, TransferErr> {
    let product: Option<(String, String, String)> = sqlx::query_as(
        r#"SELECT id,name,type FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&dto.product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let source: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id,name FROM "Warehouse" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&dto.source)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let dest: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id,name FROM "Warehouse" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(&dto.destination)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (_, product_name, product_type) =
        product.ok_or_else(|| ApiError::not_found("Product not found"))?;
    let (_, source_name) = source
        .ok_or_else(|| ApiError::not_found(format!("Source warehouse {} not found", dto.source)))?;
    let (_, dest_name) = dest.ok_or_else(|| {
        ApiError::not_found(format!(
            "Destination warehouse {} not found",
            dto.destination
        ))
    })?;
    if dto.source == dto.destination {
        return Err(ApiError::bad("Source and destination warehouses must be different").into());
    }
    if dto.variant_id.is_none() && product_type == "variable" {
        return Err(ApiError::bad(
            "Variable products use variant-level stock management. \
             Select a specific variant to transfer instead.",
        )
        .into());
    }
    if let Some(vid) = &dto.variant_id {
        let variant: Option<(String, String)> = sqlx::query_as(
            r#"SELECT "productId",sku FROM "ProductVariant"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let (v_product, v_sku) = variant.ok_or_else(|| ApiError::not_found("Variant not found"))?;
        if v_product != dto.product_id {
            return Err(ApiError::bad(format!(
                "Variant {v_sku} does not belong to the selected product."
            ))
            .into());
        }
    }
    let existing: Option<(Value,)> = {
        let sql = format!(
            r#"SELECT {TRANSFER_JSON} FROM "StockTransfer" t {TRANSFER_JOINS}
               WHERE t.tenant_id=$1::uuid AND t."idempotencyKey"=$2 LIMIT 1"#
        );
        sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t)
            .bind(&dto.idempotency_key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?
    };
    if let Some((mut w,)) = existing {
        if let Some(o) = w.as_object_mut() {
            o.remove("sourceWarehouse");
            o.remove("destWarehouse");
        }
        return Ok(w);
    }
    let transfer_id = Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "StockTransfer"
           (tenant_id,id,"idempotencyKey","sourceWarehouseId","destWarehouseId",
            status,notes,"performedBy")
           VALUES ($1::uuid,$2,$3,$4,$5,'IN_PROGRESS',$6,$7)"#,
    )
    .bind(t)
    .bind(&transfer_id)
    .bind(&dto.idempotency_key)
    .bind(&dto.source)
    .bind(&dto.destination)
    .bind(&dto.notes)
    .bind(&dto.performed_by)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let consumed = match repo_fifo::consume_fifo(
        conn,
        t,
        &dto.product_id,
        dto.variant_id.as_deref(),
        &dto.source,
        dto.quantity,
        "TRANSFER_OUT",
        "STOCK_TRANSFER",
        &transfer_id,
        false,
    )
    .await
    {
        Ok(c) => c,
        Err(short) => {
            let notes = format!(
                "{} — not executed: {} of {} unit(s) have no cost basis at {}. {}",
                dto.notes.as_deref().unwrap_or_default(),
                short.shortfall,
                dto.quantity,
                source_name,
                short.api.message()
            )
            .trim()
            .to_string();
            sqlx::query(
                r#"UPDATE "StockTransfer" AS t
                   SET status='PARTIAL',"completedAt"=clock_timestamp(),notes=$3
                   WHERE t.tenant_id=$1::uuid AND t.id=$2"#,
            )
            .bind(t)
            .bind(&transfer_id)
            .bind(notes)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            return Err(TransferErr {
                api: short.api,
                partial: true,
            });
        }
    };
    operate_physical(
        conn,
        t,
        "deduct",
        &PhysicalOp {
            product_id: &dto.product_id,
            variant_id: dto.variant_id.as_deref(),
            warehouse_id: &dto.source,
            qty: dto.quantity,
            bin_location_id: dto.source_bin.as_deref(),
            reference: format!("Transfer {transfer_id} to {dest_name}"),
            performed_by: Some(&dto.performed_by),
            ledger_type: Some("TRANSFER_OUT"),
            unit_cost: None,
            consumes_reservation: false,
        },
    )
    .await?;
    for lot in &consumed {
        let consumption: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "CostingLotConsumption"
               WHERE tenant_id=$1::uuid AND "costingLotId"=$2 AND type='TRANSFER_OUT'
                 AND "referenceType"='STOCK_TRANSFER' AND "referenceId"=$3 LIMIT 1"#,
        )
        .bind(t)
        .bind(&lot.lot_id)
        .bind(&transfer_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let lot_number = format!(
            "TRF-{}-{}-{}",
            &transfer_id[..8],
            repo::now_millis(),
            &Uuid::new_v4().simple().to_string()[..4]
        );
        sqlx::query(
            r#"INSERT INTO "CostingLot"
               (tenant_id,id,"productId","variantId","warehouseId","lotNumber",
                "unitCost","totalCost",quantity,"remainingQty","receivedAt",
                "transferId","sourceConsumptionId")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::numeric,$8::numeric,$9,$9,
                       clock_timestamp(),$10,$11)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&dto.product_id)
        .bind(&dto.variant_id)
        .bind(&dto.destination)
        .bind(lot_number)
        .bind(&lot.unit_cost)
        .bind(repo::exact_total_cost(&lot.unit_cost, lot.quantity))
        .bind(lot.quantity)
        .bind(&transfer_id)
        .bind(consumption.map(|c| c.0))
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    operate_physical(
        conn,
        t,
        "add",
        &PhysicalOp {
            product_id: &dto.product_id,
            variant_id: dto.variant_id.as_deref(),
            warehouse_id: &dto.destination,
            qty: dto.quantity,
            bin_location_id: dto.destination_bin.as_deref(),
            reference: format!("Transfer {transfer_id} from {source_name}"),
            performed_by: Some(&dto.performed_by),
            ledger_type: Some("TRANSFER_IN"),
            unit_cost: None,
            consumes_reservation: false,
        },
    )
    .await?;
    sqlx::query(
        r#"INSERT INTO "InventoryLog"
           (tenant_id,id,"productId","variantId",quantity,type,reason,"performedBy")
           VALUES ($1::uuid,$2,$3,$4,$5,'transfer',$6,$7)"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(&dto.product_id)
    .bind(&dto.variant_id)
    .bind(dto.quantity)
    .bind(format!(
        "Transferred {} units from {source_name} to {dest_name}{}",
        dto.quantity,
        dto.notes
            .as_deref()
            .map(|n| format!(": {n}"))
            .unwrap_or_default()
    ))
    .bind(&dto.performed_by)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    sqlx::query(
        r#"UPDATE "StockTransfer" AS t
           SET status='COMPLETED',"completedAt"=clock_timestamp()
           WHERE t.tenant_id=$1::uuid AND t.id=$2"#,
    )
    .bind(t)
    .bind(&transfer_id)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(json!({
        "id": transfer_id, "productId": dto.product_id, "productName": product_name,
        "quantity": dto.quantity, "source": dto.source, "destination": dto.destination,
    }))
}

/// Approve: CAS claim + all items one tx; on failure a separate
/// closeout tx stamps APPROVAL_FAILED (Node parity).
pub(super) async fn approve_transfer_request(
    db: &DbPool,
    t: Uuid,
    id: &str,
    performed_by: &str,
) -> Result<Value, ApiError> {
    let item_count = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(-1));
    let result = with_tenant(db, t, TxOptions::default(), |conn| {
        let item_count = item_count.clone();
        let (id, performed_by) = (id.to_string(), performed_by.to_string());
        Box::pin(async move {
            let request: Option<(String, Option<String>, String, String)> = sqlx::query_as(
                r#"SELECT status,notes,"sourceWarehouseId","destWarehouseId"
                   FROM "StockTransfer" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (status, notes, source, dest) =
                request.ok_or_else(|| ApiError::not_found("Transfer request not found"))?;
            let items: Vec<(String, String, Option<String>, i64)> = sqlx::query_as(
                r#"SELECT id,"productId","variantId",quantity FROM "StockTransferItem"
                   WHERE tenant_id=$1::uuid AND "transferId"=$2 ORDER BY id ASC"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if items.is_empty() {
                return Err(ApiError::bad("Transfer request has no items to move"));
            }
            if status != "REQUESTED" {
                return Err(ApiError::conflict(format!(
                    "Transfer request is already {}",
                    status.to_lowercase().replace('_', " ")
                )));
            }
            item_count.store(items.len() as i64, std::sync::atomic::Ordering::SeqCst);
            let claimed: Option<(String,)> = sqlx::query_as(
                r#"UPDATE "StockTransfer" AS t SET status='APPROVING'
                   WHERE t.tenant_id=$1::uuid AND t.id=$2 AND t.status='REQUESTED'
                   RETURNING t.id"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if claimed.is_none() {
                return Err(ApiError::conflict("Transfer request was already handled"));
            }
            let mut executed: Vec<String> = Vec::new();
            for (item_id, product_id, variant_id, quantity) in items {
                let movement = transfer_in_tx(
                    conn,
                    t,
                    &TransferInput {
                        product_id,
                        variant_id,
                        source: source.clone(),
                        destination: dest.clone(),
                        quantity,
                        notes: Some(format!("Approved POS transfer request {id}")),
                        source_bin: None,
                        destination_bin: None,
                        idempotency_key: format!("APPROVE_{id}_{item_id}"),
                        performed_by: performed_by.clone(),
                    },
                )
                .await
                .map_err(|e| e.api)?;
                executed.push(movement["id"].as_str().unwrap_or_default().to_string());
            }
            sqlx::query(
                r#"UPDATE "StockTransfer" AS t
                   SET status='FULFILLED',"completedAt"=clock_timestamp(),notes=$3
                   WHERE t.tenant_id=$1::uuid AND t.id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(
                format!(
                    "{} — fulfilled: {}",
                    notes.as_deref().unwrap_or_default(),
                    executed.join(", ")
                )
                .trim()
                .to_string(),
            )
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    if let Err(e) = result {
        let count = item_count.load(std::sync::atomic::Ordering::SeqCst);
        let count_label = if count < 0 {
            "?".to_string()
        } else {
            count.to_string()
        };
        let failure = e.message();
        let _ = with_tenant(db, t, TxOptions::default(), |conn| {
            let (id, failure) = (id.to_string(), failure.clone());
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "StockTransfer" AS t SET status='APPROVAL_FAILED',notes=$3
                       WHERE t.tenant_id=$1::uuid AND t.id=$2
                         AND t.status IN ('REQUESTED','APPROVING')"#,
                )
                .bind(t)
                .bind(&id)
                .bind(
                    format!("approval failed, no stock moved (0/{count_label} item(s)): {failure}")
                        .trim()
                        .to_string(),
                )
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await;
        return Err(e);
    }
    load_transfer_request(db, t, id).await
}

pub(super) async fn load_transfer_request(
    db: &DbPool,
    t: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    with_tenant(db, t, TxOptions::default(), |conn| {
        let id = id.to_string();
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {TRANSFER_JSON} FROM "StockTransfer" t {TRANSFER_JOINS}
                   WHERE t.tenant_id=$1::uuid AND t.id=$2 LIMIT 1"#
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let header = row
                .map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Transfer request not found"))?;
            let enriched = enrich_transfers(conn, t, vec![header]).await?;
            Ok::<_, ApiError>(enriched.into_iter().next().unwrap_or(Value::Null))
        })
    })
    .await
}

pub(super) async fn reject_transfer_request(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    performed_by: &str,
    reason: Option<&str>,
) -> Result<Value, ApiError> {
    let current: Option<(String, Option<String>)> = sqlx::query_as(
        r#"SELECT status,notes FROM "StockTransfer"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (status, notes) =
        current.ok_or_else(|| ApiError::not_found("Transfer request not found"))?;
    let mut detail = vec!["rejected".to_string()];
    if let Some(r) = reason.map(str::trim).filter(|r| !r.is_empty()) {
        detail.push(format!("reason: {r}"));
    }
    detail.push(format!("by {performed_by}"));
    let new_notes = format!(
        "{} — {}",
        notes.as_deref().unwrap_or_default(),
        detail.join(", ")
    )
    .trim()
    .to_string();
    let updated: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "StockTransfer" AS t SET status='REJECTED',notes=$3
           WHERE t.tenant_id=$1::uuid AND t.id=$2 AND t.status='REQUESTED'
           RETURNING t.id"#,
    )
    .bind(t)
    .bind(id)
    .bind(new_notes)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if updated.is_none() {
        return Err(ApiError::conflict(format!(
            "Transfer request is already {}",
            status.to_lowercase().replace('_', " ")
        )));
    }
    let sql = format!(
        r#"SELECT {TRANSFER_JSON} FROM "StockTransfer" t {TRANSFER_JOINS}
           WHERE t.tenant_id=$1::uuid AND t.id=$2 LIMIT 1"#
    );
    let header: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    let header = header.0;
    let enriched = enrich_transfers(conn, t, vec![header]).await?;
    Ok(enriched.into_iter().next().unwrap_or(Value::Null))
}
