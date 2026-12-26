//! Stock write handlers. Reconciliation routes (wave 28) keep
//! controller-edge validation, then run repo_reconcile legs in one
//! tenant tx (finder preview / apply / fix-all / q8-settle).
use super::dto::*;
use super::handlers::{StockState, email, tenant};
use super::repo;
use super::repo_adjust::{AdjustInput, adjust as adjust_op};
use super::repo_ops::{
    ManualReservation, PhysicalAdjust, assert_not_variable, create_manual_reservation,
    physical_adjust_item, release_reservation,
};
use super::repo_transfer::{
    TransferInput, approve_transfer_request, reject_transfer_request, transfer as transfer_op,
};
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::{TxOptions, with_tenant};
use serde_json::{Value, json};
use uuid::Uuid;

fn parse_adjust(b: &AdjustBody, performed_by: String) -> Result<AdjustInput, ApiError> {
    Ok(AdjustInput {
        product_id: b.product_id.clone(),
        variant_id: b.variant_id.clone(),
        combo_id: b.combo_id.clone(),
        quantity: int_qty(&b.quantity, "quantity")?,
        reason: req_string(&b.reason, "reason")?,
        confirm_destructive: b.confirm_destructive.unwrap_or(false),
        performed_by,
    })
}

pub async fn adjust(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<AdjustBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let input = parse_adjust(&body, email(&user))?;
    Ok(Json(adjust_op(&s.db, t, input).await?))
}

pub async fn bulk_adjust(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<BulkAdjustBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let performed_by = email(&user);
    let mut results: Vec<Value> = Vec::new();
    for item in &body.items {
        // Node: each item its own adjust() tx, failures captured.
        let mut entry = json!({
            "productId": item.product_id, "variantId": item.variant_id,
            "comboId": item.combo_id,
            "quantity": item.quantity.clone().unwrap_or(Value::Null),
            "reason": item.reason,
            "confirmDestructive": item.confirm_destructive,
        });
        // Node spreads the item; undefined fields are absent in JSON.
        if let Some(o) = entry.as_object_mut() {
            o.retain(|_, v| !v.is_null());
        }
        match parse_adjust(item, performed_by.clone()) {
            Ok(input) => match adjust_op(&s.db, t, input).await {
                Ok(result) => {
                    entry["success"] = json!(true);
                    entry["result"] = result;
                }
                Err(e) => {
                    entry["success"] = json!(false);
                    entry["error"] = json!(e.message());
                }
            },
            Err(e) => {
                entry["success"] = json!(false);
                entry["error"] = json!(e.message());
            }
        }
        results.push(entry);
    }
    let total = results
        .iter()
        .filter(|r| r["success"] == json!(true))
        .count();
    Ok(Json(json!({"results": results, "totalAdjusted": total})))
}

pub async fn transfer(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<TransferBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let quantity = int_qty(&body.quantity, "quantity")?;
    if quantity < 1 {
        return Err(ApiError::bad("quantity must not be less than 1"));
    }
    if let Some(key) = &body.idempotency_key
        && key.is_empty()
    {
        return Err(ApiError::bad("idempotencyKey should not be empty"));
    }
    // InventoryEnabledGuard runs before the service in Node.
    with_tenant(&s.db, t, super::handlers::ro(), |conn| {
        Box::pin(async move { repo::require_inventory_enabled(conn, t).await })
    })
    .await?;
    let key = body
        .idempotency_key
        .clone()
        .filter(|k| !k.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let input = TransferInput {
        product_id: req_string(&body.product_id, "productId")?,
        variant_id: body.variant_id.clone(),
        source: req_string(&body.source_location, "sourceLocation")?,
        destination: req_string(&body.destination_location, "destinationLocation")?,
        quantity,
        notes: body.notes.clone(),
        source_bin: body.source_bin_id.clone(),
        destination_bin: body.destination_bin_id.clone(),
        idempotency_key: key,
        performed_by: email(&user),
    };
    Ok(Json(transfer_op(&s.db, t, input).await?))
}

pub async fn approve(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, super::handlers::ro(), |conn| {
        Box::pin(async move { repo::require_inventory_enabled(conn, t).await })
    })
    .await?;
    Ok(Json(
        approve_transfer_request(&s.db, t, &id, &email(&user)).await?,
    ))
}

pub async fn reject(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    body: Option<Json<RejectBody>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let reason = body.and_then(|Json(b)| b.reason);
    let performed_by = email(&user);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            reject_transfer_request(conn, t, &id, &performed_by, reason.as_deref()).await
        })
    })
    .await?;
    Ok(Json(out))
}

fn parse_physical(
    item: &PhysicalItem,
    warehouse_id: String,
    reason: String,
    confirm: bool,
    performed_by: String,
) -> Result<PhysicalAdjust, ApiError> {
    Ok(PhysicalAdjust {
        product_id: req_string(&item.product_id, "productId")?,
        variant_id: item.variant_id.clone(),
        warehouse_id,
        quantity: int_qty(&item.quantity, "quantity")?,
        reason,
        bin_location_id: item.bin_location_id.clone(),
        unit_cost: unit_cost(&item.unit_cost)?,
        confirm_destructive: confirm,
        performed_by,
    })
}
fn require_unit_cost(quantity: i64, unit_cost: &Option<String>) -> Result<(), ApiError> {
    let ok = unit_cost
        .as_deref()
        .map(|c| repo::dec(Some(c)) > rust_decimal::Decimal::ZERO)
        .unwrap_or(false);
    if quantity > 0 && !ok {
        return Err(ApiError::bad("Unit cost is required when adding stock"));
    }
    Ok(())
}

pub async fn physical_adjust(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<PhysicalItem>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let dto = parse_physical(
        &body,
        req_string(&body.warehouse_id, "warehouseId")?,
        req_string(&body.reason, "reason")?,
        body.confirm_destructive.unwrap_or(false),
        email(&user),
    )?;
    require_unit_cost(dto.quantity, &dto.unit_cost)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::require_inventory_enabled(conn, t).await?;
            assert_not_variable(conn, t, &dto.product_id, dto.variant_id.as_deref()).await?;
            physical_adjust_item(conn, t, &dto).await
        })
    })
    .await?;
    Ok(Json(json!({"ok": true})))
}

pub async fn physical_bulk_adjust(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<PhysicalBulkBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let warehouse_id = req_string(&body.warehouse_id, "warehouseId")?;
    let reason = req_string(&body.reason, "reason")?;
    if body.items.is_empty() {
        return Err(ApiError::bad("items must contain at least 1 elements"));
    }
    let confirm = body.confirm_destructive.unwrap_or(false);
    let performed_by = email(&user);
    let items: Vec<PhysicalAdjust> = body
        .items
        .iter()
        .map(|i| {
            parse_physical(
                i,
                warehouse_id.clone(),
                reason.clone(),
                confirm,
                performed_by.clone(),
            )
        })
        .collect::<Result<_, _>>()?;
    if items.iter().any(|i| i.quantity > 0) && items.iter().any(|i| i.quantity < 0) {
        return Err(ApiError::bad(
            "Cannot mix positive and negative adjustments in the same request",
        ));
    }
    for item in &items {
        require_unit_cost(item.quantity, &item.unit_cost)?;
    }
    // Fail-fast guard pass in one tx, then per-item txs (Node shape).
    let items = std::sync::Arc::new(items);
    {
        let items = items.clone();
        with_tenant(&s.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo::require_inventory_enabled(conn, t).await?;
                for item in items.iter() {
                    assert_not_variable(conn, t, &item.product_id, item.variant_id.as_deref())
                        .await?;
                }
                for item in items.iter() {
                    super::repo_write::assert_not_destructive_physical(
                        conn,
                        t,
                        &item.product_id,
                        item.variant_id.as_deref(),
                        &item.warehouse_id,
                        item.quantity.min(0).abs(),
                        item.confirm_destructive,
                    )
                    .await?;
                }
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    }
    for item in items.iter() {
        let item = item.clone();
        with_tenant(&s.db, t, TxOptions::default(), |conn| {
            Box::pin(async move { physical_adjust_item(conn, t, &item).await })
        })
        .await?;
    }
    Ok(Json(json!({"ok": true})))
}

pub async fn create_reservation_handler(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<CreateReservationBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let quantity = int_qty(&body.quantity, "quantity")?;
    if quantity < 1 {
        return Err(ApiError::bad("quantity must not be less than 1"));
    }
    if let Some(key) = &body.idempotency_key
        && key.trim().is_empty()
    {
        return Err(ApiError::bad("idempotencyKey should not be empty"));
    }
    let input = ManualReservation {
        product_id: req_string(&body.product_id, "productId")?,
        variant_id: body.variant_id.clone().filter(|v| !v.trim().is_empty()),
        warehouse_id: req_string(&body.warehouse_id, "warehouseId")?,
        quantity,
        note: body.note.clone(),
        idempotency_key: body.idempotency_key.clone(),
        performed_by: email(&user),
    };
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { create_manual_reservation(conn, t, &input).await })
    })
    .await?;
    Ok(Json(out))
}

pub async fn release_reservation_handler(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let performed_by = email(&user);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { release_reservation(conn, t, &id, &performed_by).await })
    })
    .await?;
    Ok(Json(out))
}

/// POST /api/inventory/reconcile — finder preview, no writes.
pub async fn reconcile(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    body: Option<Json<ReconcileBody>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let dry_run = body.and_then(|Json(b)| b.dry_run).unwrap_or(true);
    let out = with_tenant(&s.db, t, super::handlers::ro(), |conn| {
        Box::pin(async move {
            let rows = super::repo_reconcile::find_rows(conn, t).await?;
            Ok::<_, ApiError>(super::repo_reconcile::report(&rows, dry_run))
        })
    })
    .await?;
    Ok(Json(out))
}

async fn recon_apply(
    s: &StockState,
    t: Uuid,
    body: &ReconcileBody,
    selected_only: bool,
    performed_by: String,
) -> HandlerResult {
    let selected: Option<std::collections::HashSet<String>> = if selected_only {
        body.row_ids
            .as_ref()
            .map(|ids| ids.iter().cloned().collect())
    } else {
        None
    };
    let dry_run = body.dry_run.unwrap_or(false);
    let reference = format!(
        "reconciliation-{}",
        body.backup_id.as_deref().unwrap_or("fix-all")
    );
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_reconcile::apply_rows(
                conn,
                t,
                selected.as_ref(),
                dry_run,
                &reference,
                &performed_by,
            )
            .await
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn reconcile_apply(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<ReconcileBody>,
) -> HandlerResult {
    if body.confirmed != Some(true) {
        return Err(ApiError::bad(
            "Apply requires confirmed=true — preview the report and confirm first.",
        ));
    }
    if body
        .backup_id
        .as_deref()
        .is_none_or(|b| b.trim().is_empty())
    {
        return Err(ApiError::bad(
            "Apply requires the id of a restore-tested backup taken immediately before the run.",
        ));
    }
    let t = tenant(&ctx)?;
    recon_apply(&s, t, &body, true, email(&user)).await
}

pub async fn reconcile_fix_all(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<ReconcileBody>,
) -> HandlerResult {
    if body.confirmed != Some(true) {
        return Err(ApiError::bad(
            "Fix-all requires confirmed=true — preview the report and confirm first.",
        ));
    }
    let t = tenant(&ctx)?;
    recon_apply(&s, t, &body, false, email(&user)).await
}

/// POST /api/inventory/reconciliation/q8-settle (superadmin route
/// meta): lot alignment + reserved-excess clamp, one tx.
pub async fn q8_settle(
    State(s): State<StockState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    body: Option<Json<ReconcileBody>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let performed_by = email(&user);
    if body.and_then(|Json(b)| b.dry_run).unwrap_or(false) {
        let out = with_tenant(&s.db, t, super::handlers::ro(), |conn| {
            Box::pin(async move {
                let rows = super::repo_reconcile::find_rows(conn, t).await?;
                Ok::<_, ApiError>(super::repo_reconcile::report(&rows, true))
            })
        })
        .await?;
        return Ok(Json(out));
    }
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move { super::repo_reconcile::q8_settle(conn, t, &performed_by).await })
    })
    .await?;
    Ok(Json(out))
}
