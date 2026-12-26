//! inventory.adjust closure (Node inventory-write adjustInTx).
use super::dto::ApiError;
use super::repo;
use super::repo_write::{ManagedOp, operate_managed};
use ecomate_db::{DbPool, IsolationLevel, TxOptions, with_tenant};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) struct AdjustInput {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub combo_id: Option<String>,
    pub quantity: i64,
    pub reason: String,
    pub confirm_destructive: bool,
    pub performed_by: String,
}

/// 'inventory.adjust' — Serializable + whole-tx retry (40001/40P01, x3).
pub(super) async fn adjust(db: &DbPool, t: Uuid, input: AdjustInput) -> Result<Value, ApiError> {
    let input = std::sync::Arc::new(input);
    for attempt in 1..=3 {
        let input = input.clone();
        let opts = TxOptions {
            isolation: IsolationLevel::Serializable,
            ..Default::default()
        };
        match with_tenant(db, t, opts, |conn| {
            Box::pin(async move { adjust_in_tx(conn, t, &input).await })
        })
        .await
        {
            Ok(v) => return Ok(v),
            Err(e)
                if attempt < 3 && matches!(e.db_code.as_deref(), Some("40001") | Some("40P01")) =>
            {
                continue;
            }
            Err(e) => return Err(e),
        }
    }
    Err(ApiError::bad("adjust retry exhausted"))
}

async fn adjust_in_tx(
    conn: &mut PgConnection,
    t: Uuid,
    input: &AdjustInput,
) -> Result<Value, ApiError> {
    // Guard product (exact Node order/messages).
    let guard: Option<(Option<String>, bool)> = if let Some(pid) = &input.product_id {
        sqlx::query_as(
            r#"SELECT "availabilityMode"::text,"manageStock" FROM "Product"
               WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(pid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?
    } else if let Some(vid) = &input.variant_id {
        sqlx::query_as(
            r#"SELECT p."availabilityMode"::text,p."manageStock"
               FROM "ProductVariant" v
               JOIN "Product" p ON p.id=v."productId" AND p.tenant_id=$1::uuid
               WHERE v.tenant_id=$1::uuid AND v.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?
    } else {
        None
    };
    if let Some((mode, manage)) = guard {
        match mode.as_deref() {
            Some("ALWAYS_IN_STOCK") => {
                return Err(ApiError::bad(
                    "Product is always in stock — no adjustments allowed",
                ));
            }
            Some("ALWAYS_OUT_OF_STOCK") => {
                return Err(ApiError::bad(
                    "Product is always out of stock — no adjustments allowed",
                ));
            }
            Some("INVENTORY_CONTROLLED") => {
                return Err(ApiError::bad(
                    "Use Purchase Orders for inventory-controlled products",
                ));
            }
            _ => {}
        }
        if !manage {
            return Err(ApiError::bad("Stock tracking is disabled for this product"));
        }
    }
    let q = input.quantity;
    if let Some(combo_id) = &input.combo_id {
        return adjust_combo(conn, t, input, combo_id).await;
    }
    if let Some(vid) = &input.variant_id {
        #[allow(clippy::type_complexity)]
        let row: Option<(String, String, i64, i64, String, String)> = sqlx::query_as(
            r#"SELECT v.id,COALESCE(v.sku,''),v.stock::bigint,v."reservedStock"::bigint,v."productId",p.name
               FROM "ProductVariant" v
               JOIN "Product" p ON p.id=v."productId" AND p.tenant_id=$1::uuid
               WHERE v.tenant_id=$1::uuid AND v.id=$2 LIMIT 1"#,
        )
        .bind(t)
        .bind(vid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let (id, sku, stock, reserved, product_id, product_name) =
            row.ok_or_else(|| ApiError::not_found("Variant not found"))?;
        if q < 0 && stock + q < 0 {
            return Err(ApiError::bad(format!(
                "Insufficient stock for variant {sku}. Available: {stock}, needed: {}.",
                q.abs()
            )));
        }
        super::repo_write::assert_not_destructive_managed(
            &format!("variant {sku}"),
            stock,
            reserved,
            q.min(0).abs(),
            input.confirm_destructive,
        )?;
        operate_managed(
            conn,
            t,
            if q >= 0 { "add" } else { "scrap" },
            &ManagedOp {
                product_id: &product_id,
                variant_id: Some(vid),
                qty: q.abs(),
                reference: if input.reason.is_empty() {
                    "manual-adjustment".into()
                } else {
                    format!("adjust-{}", input.reason)
                },
                performed_by: Some(&input.performed_by),
                ledger_type: "ADJUSTMENT",
            },
        )
        .await?;
        return Ok(json!({
            "id": id, "sku": sku, "stock": stock + q,
            "productId": product_id, "productName": product_name,
        }));
    }
    let Some(pid) = &input.product_id else {
        return Err(ApiError::bad(
            "Either productId, variantId, or comboId is required",
        ));
    };
    #[allow(clippy::type_complexity)]
    let row: Option<(String, String, Option<String>, String, bool, i64, i64)> = sqlx::query_as(
        r#"SELECT id,name,sku,type::text,"manageStock",stock::bigint,"reservedStock"::bigint
               FROM "Product" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(pid)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (_, name, _, ptype, manage, stock, reserved) =
        row.ok_or_else(|| ApiError::not_found("Product not found"))?;
    if !manage {
        return Err(ApiError::bad(
            "This product does not manage stock. Stock adjustments are disabled.",
        ));
    }
    if ptype == "variable" {
        return Err(ApiError::bad(
            "Variable products use variant-level stock management. \
             Select a specific variant instead.",
        ));
    }
    if q < 0 && stock + q < 0 {
        return Err(ApiError::bad(format!(
            "Insufficient stock for product {name}. Available: {stock}, needed: {}.",
            q.abs()
        )));
    }
    super::repo_write::assert_not_destructive_managed(
        &name,
        stock,
        reserved,
        q.min(0).abs(),
        input.confirm_destructive,
    )?;
    operate_managed(
        conn,
        t,
        if q >= 0 { "add" } else { "scrap" },
        &ManagedOp {
            product_id: pid,
            variant_id: None,
            qty: q.abs(),
            reference: format!(
                "adjust-{}",
                if input.reason.is_empty() {
                    "Manual stock adjustment"
                } else {
                    &input.reason
                }
            ),
            performed_by: Some(&input.performed_by),
            ledger_type: "ADJUSTMENT",
        },
    )
    .await?;
    let after: (String, String, i64, Option<String>) = sqlx::query_as(
        r#"SELECT id,name,stock::bigint AS "managedStockQuantity",sku FROM "Product"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(pid)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(json!({
        "id": after.0, "name": after.1,
        "managedStockQuantity": after.2, "sku": after.3,
    }))
}

async fn adjust_combo(
    conn: &mut PgConnection,
    t: Uuid,
    input: &AdjustInput,
    combo_id: &str,
) -> Result<Value, ApiError> {
    let combo: Option<(String, String)> =
        sqlx::query_as(r#"SELECT id,name FROM "Combo" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
            .bind(t)
            .bind(combo_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
    let (combo_pk, combo_name) = combo.ok_or_else(|| ApiError::not_found("Combo not found"))?;
    #[allow(clippy::type_complexity)]
    let items: Vec<(
        String,
        Option<String>,
        i64,
        String,
        bool,
        i64,
        i64,
        Option<String>,
        Option<i64>,
        Option<i64>,
    )> = sqlx::query_as(
        r#"SELECT ci."productId",ci."variantId",ci.quantity::bigint,p.name,p."manageStock",
                  p.stock::bigint,p."reservedStock"::bigint,v.sku,v.stock::bigint,v."reservedStock"::bigint
           FROM "ComboItem" ci
           JOIN "Product" p ON p.id=ci."productId" AND p.tenant_id=$1::uuid
           LEFT JOIN "ProductVariant" v ON v.id=ci."variantId" AND v.tenant_id=$1::uuid
           WHERE ci.tenant_id=$1::uuid AND ci."comboId"=$2 ORDER BY ci.id ASC"#,
    )
    .bind(t)
    .bind(combo_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mut adjusted: Vec<Value> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for (pid, vid, item_qty, pname, pmanage, pstock, pres, vsku, vstock, vres) in items {
        let qty = input.quantity * item_qty;
        if let Some(vid) = &vid {
            let avail = vstock.unwrap_or(0);
            if qty < 0 && avail + qty < 0 {
                return Err(ApiError::bad(format!(
                    "Insufficient stock for variant {}. Available: {avail}, needed: {}.",
                    vsku.as_deref().unwrap_or("unknown"),
                    qty.abs()
                )));
            }
            super::repo_write::assert_not_destructive_managed(
                &format!("variant {}", vsku.as_deref().unwrap_or("unknown")),
                avail,
                vres.unwrap_or(0),
                qty.min(0).abs(),
                input.confirm_destructive,
            )?;
            sqlx::query(
                r#"UPDATE "ProductVariant" AS v SET stock=v.stock+$3,
                   "updatedAt"=clock_timestamp()
                   WHERE v.tenant_id=$1::uuid AND v.id=$2"#,
            )
            .bind(t)
            .bind(vid)
            .bind(qty)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            record_combo_ledger(
                conn,
                t,
                input,
                combo_id,
                &combo_name,
                &pid,
                Some(vid),
                qty,
                avail,
            )
            .await?;
            adjusted.push(json!({"productId": pid, "productName": pname, "quantity": qty}));
        } else if pmanage {
            if qty < 0 && pstock + qty < 0 {
                return Err(ApiError::bad(format!(
                    "Insufficient stock for product {pname}. Available: {pstock}, needed: {}.",
                    qty.abs()
                )));
            }
            super::repo_write::assert_not_destructive_managed(
                &pname,
                pstock,
                pres,
                qty.min(0).abs(),
                input.confirm_destructive,
            )?;
            sqlx::query(
                r#"UPDATE "Product" AS p SET stock=p.stock+$3,"updatedAt"=clock_timestamp()
                   WHERE p.tenant_id=$1::uuid AND p.id=$2"#,
            )
            .bind(t)
            .bind(&pid)
            .bind(qty)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            record_combo_ledger(
                conn,
                t,
                input,
                combo_id,
                &combo_name,
                &pid,
                None,
                qty,
                pstock,
            )
            .await?;
            adjusted.push(json!({"productId": pid, "productName": pname, "quantity": qty}));
        } else {
            skipped.push(format!(
                "{pname} (stock tracking not enabled — no change needed)"
            ));
        }
    }
    let mut result = json!({"id": combo_pk, "name": combo_name, "items": adjusted});
    if !skipped.is_empty() {
        result["info"] = json!(format!(
            "{} item(s) skipped: {}",
            skipped.len(),
            skipped.join("; ")
        ));
    }
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
async fn record_combo_ledger(
    conn: &mut PgConnection,
    t: Uuid,
    input: &AdjustInput,
    combo_id: &str,
    combo_name: &str,
    product_id: &str,
    variant_id: Option<&str>,
    qty: i64,
    before: i64,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "ManagedStockLedger"
           (tenant_id,id,"productId","variantId",quantity,direction,type,
            "stockBefore","stockAfter","referenceType","referenceId",note,"performedById")
           VALUES ($1::uuid,$2,$3,$4,$5,$6::"MovementDirection",
                   $7::"ManagedStockMovementType",$8,$9,
                   'ADJUSTMENT'::"ReferenceEntity",$10,$11,$12)"#,
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(product_id)
    .bind(variant_id)
    .bind(qty.abs())
    .bind(if qty > 0 { "IN" } else { "OUT" })
    .bind(if qty > 0 {
        "MANUAL_ADD"
    } else {
        "MANUAL_REMOVE"
    })
    .bind(before)
    .bind(before + qty)
    .bind(combo_id)
    .bind(if input.reason.is_empty() {
        format!("Combo \"{combo_name}\" stock adjustment")
    } else {
        input.reason.clone()
    })
    .bind(&input.performed_by)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}
