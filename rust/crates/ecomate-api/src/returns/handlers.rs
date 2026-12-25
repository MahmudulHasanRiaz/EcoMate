//! Thin return handlers (Node returns.service.ts).
//! create = createReturnInTx money closure; mark-received = guarded
//! restore core + dispatch status leg; mark-damaged = damage write-off
//! closure. Post-commit referral conversion hook (PARTIAL create) is
//! the one named side leg not reproduced — it lives in the referrals
//! module with no pub(crate) entry (Node: resilient, failure only logs).
use super::create::{CreateReturnInput, create_return_in_tx, restore_stock_for_return_tx};
use super::dto::*;
use super::repo;
use super::stock_core as core;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ReturnsState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

pub async fn list(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = q
        .page
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(1)
        .max(1);
    let limit = q
        .limit
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let search = q
        .search
        .as_deref()
        .filter(|v| !v.is_empty())
        .map(|v| format!("%{}%", escape_like(v)));
    let from = q.date_from.as_deref().and_then(wall);
    let to = q.date_to.as_deref().and_then(wall);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let where_sql = r#"r.tenant_id=$1::uuid
                AND ($2::text IS NULL OR r."orderId"=$2)
                AND ($3::text IS NULL OR r.status::text=$3)
                AND ($4::text IS NULL OR r.type::text=$4)
                AND ($5::text IS NULL OR r.source::text=$5)
                AND ($6::text IS NULL OR r.courier=$6)
                AND ($7::text IS NULL OR r."exchangeOrderId"=$7)
                AND ($8::text IS NULL OR r."createdAt" >= $8::timestamp)
                AND ($9::text IS NULL OR r."createdAt" <= $9::timestamp)
                AND ($10::text IS NULL OR r."displayId" ILIKE $10 ESCAPE '\')"#;
            let sql = format!(
                r#"SELECT ({} || jsonb_build_object('order',
                     CASE WHEN o.id IS NULL THEN NULL ELSE
                       jsonb_build_object('id',o.id,'displayId',o."displayId") END)) AS j
                   FROM "Return" r
                   LEFT JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1::uuid
                   WHERE {where_sql}
                   ORDER BY r."createdAt" DESC, r.id DESC LIMIT $11 OFFSET $12"#,
                repo::RETURN_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(q.order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(q.status.as_deref().filter(|v| !v.is_empty()))
                .bind(q.return_type.as_deref().filter(|v| !v.is_empty()))
                .bind(q.source.as_deref().filter(|v| !v.is_empty()))
                .bind(q.courier.as_deref().filter(|v| !v.is_empty()))
                .bind(q.exchange_order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(&from)
                .bind(&to)
                .bind(&search)
                .bind(limit)
                .bind((page - 1) * limit)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let count_sql = format!(r#"SELECT count(*)::text FROM "Return" r WHERE {where_sql}"#);
            let (total,): (String,) = sqlx::query_as(sqlx::AssertSqlSafe(count_sql.as_str()))
                .bind(t)
                .bind(q.order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(q.status.as_deref().filter(|v| !v.is_empty()))
                .bind(q.return_type.as_deref().filter(|v| !v.is_empty()))
                .bind(q.source.as_deref().filter(|v| !v.is_empty()))
                .bind(q.courier.as_deref().filter(|v| !v.is_empty()))
                .bind(q.exchange_order_id.as_deref().filter(|v| !v.is_empty()))
                .bind(&from)
                .bind(&to)
                .bind(&search)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let rows: Vec<Value> = rows.into_iter().map(|x| x.0).collect();
            let received_ids: Vec<String> = rows
                .iter()
                .filter_map(|r| r["receivedById"].as_str().map(str::to_string))
                .collect();
            let order_ids: Vec<String> = rows
                .iter()
                .filter_map(|r| r["orderId"].as_str().map(str::to_string))
                .collect();
            let received = repo::received_by(conn, t, &received_ids).await?;
            let items = repo::order_items(conn, t, &order_ids).await?;
            let data: Vec<Value> = rows
                .into_iter()
                .map(|r| repo::attach(r, &received, &items))
                .collect();
            Ok::<_, ApiError>(json!({
                "data": data,
                "meta": {"total": total.parse::<i64>().unwrap_or(0),
                         "page": page, "limit": limit},
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn get_one(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = p1.clone();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT ({} || jsonb_build_object('order',
                     CASE WHEN o.id IS NULL THEN NULL ELSE jsonb_build_object(
                       'id',o.id,'displayId',o."displayId",'kind',o.kind::text,
                       'createdAt',to_char(o."createdAt",
                         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                       'customerFirstName',o."customerFirstName",
                       'customerLastName',o."customerLastName",
                       'guestName',o."guestName",'customerPhone',o."customerPhone",
                       'guestPhone',o."guestPhone",
                       'secondaryPhone',o."secondaryPhone",
                       'customer',CASE WHEN c.id IS NULL THEN NULL ELSE
                         jsonb_build_object('id',c.id,'name',c.name,
                           'email',c.email,'phone',c.phone) END) END)) AS j
                   FROM "Return" r
                   LEFT JOIN "Order" o ON o.id=r."orderId" AND o.tenant_id=$1::uuid
                   LEFT JOIN "CustomerProfile" c ON c.id=o."customerId"
                     AND c.tenant_id=$1::uuid
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#,
                repo::RETURN_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let Some((mut row,)) = r else {
                return Ok::<_, ApiError>(None);
            };
            let received_ids: Vec<String> = row["receivedById"]
                .as_str()
                .map(|v| vec![v.to_string()])
                .unwrap_or_default();
            let order_ids: Vec<String> = row["orderId"]
                .as_str()
                .map(|v| vec![v.to_string()])
                .unwrap_or_default();
            let received = repo::received_by(conn, t, &received_ids).await?;
            let items = repo::order_items(conn, t, &order_ids).await?;
            row = repo::attach(row, &received, &items);
            // exchangeOrder + refund includes (Node get).
            row["exchangeOrder"] = match row["exchangeOrderId"].as_str() {
                Some(ex_id) => {
                    let ex: Option<(Value,)> = sqlx::query_as(
                        r#"SELECT jsonb_build_object('id',id,'displayId',"displayId") AS j
                           FROM "Order" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(ex_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    ex.map(|x| x.0).unwrap_or(Value::Null)
                }
                None => Value::Null,
            };
            row["refund"] = match row["refundId"].as_str() {
                Some(refund_id) => {
                    let rf: Option<(Value,)> = sqlx::query_as(
                        r#"SELECT jsonb_build_object(
                             'tenantId',tenant_id,'id',id,'orderId',"orderId",
                             'amount',trim_scale(amount)::text,'reason',reason,
                             'status',status,'processedBy',"processedBy",
                             'processedAt',CASE WHEN "processedAt" IS NULL THEN NULL
                               ELSE to_char("processedAt",
                                 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
                             'notes',notes,'method',method,
                             'exchangeOrderId',"exchangeOrderId",
                             'sourcePaymentId',"sourcePaymentId",
                             'createdAt',to_char("createdAt",
                               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                             'updatedAt',to_char("updatedAt",
                               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
                           FROM "Refund" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                    )
                    .bind(t)
                    .bind(refund_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    rf.map(|x| x.0).unwrap_or(Value::Null)
                }
                None => Value::Null,
            };
            Ok::<_, ApiError>(Some(row))
        })
    })
    .await?;
    out.map(Json)
        .ok_or_else(|| ApiError::not_found(format!("Return not found: {p1}")))
}

async fn update_fields(
    s: &ReturnsState,
    t: Uuid,
    id: &str,
    status: Option<&str>,
    refund_id: Option<&str>,
) -> Result<Value, ApiError> {
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let id = id.to_string();
        let status = status.map(str::to_string);
        let refund_id = refund_id.map(str::to_string);
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Return" AS r SET
                     status=CASE WHEN $3::text IS NULL THEN r.status
                                 ELSE $3::"ReturnStatus" END,
                     "refundId"=CASE WHEN $4::text IS NULL THEN r."refundId"
                                     ELSE $4 END,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 RETURNING {} AS j"#,
                repo::RETURN_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&status)
                .bind(&refund_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found(format!("Return not found: {id}")))
        })
    })
    .await
}

pub async fn link_refund(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(dto): Json<LinkRefundBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let refund_id = dto
        .refund_id
        .filter(|v| Uuid::parse_str(v).is_ok())
        .ok_or_else(|| ApiError::bad("refundId must be a UUID"))?;
    // Node load(id) then refund existence, exact messages.
    let exists = with_tenant(&s.db, t, ro(), |conn| {
        let p1 = p1.clone();
        let refund_id = refund_id.clone();
        Box::pin(async move {
            let ret: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Return" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if ret.is_none() {
                return Err(ApiError::not_found(format!("Return not found: {p1}")));
            }
            let refund: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Refund" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&refund_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(refund.is_some())
        })
    })
    .await?;
    if !exists {
        return Err(ApiError::not_found(format!(
            "Refund not found: {refund_id}"
        )));
    }
    Ok(Json(
        update_fields(&s, t, &p1, None, Some(&refund_id)).await?,
    ))
}

pub async fn close(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let status = with_tenant(&s.db, t, ro(), |conn| {
        let p1 = p1.clone();
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"SELECT status::text FROM "Return"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await?;
    match status.as_deref() {
        None => Err(ApiError::not_found(format!("Return not found: {p1}"))),
        Some("CLOSED") => Err(ApiError::bad("Return is already CLOSED")),
        Some(_) => Ok(Json(update_fields(&s, t, &p1, Some("CLOSED"), None).await?)),
    }
}

fn actor_email(user: &Option<Extension<AuthUser>>) -> Option<String> {
    user.as_ref()
        .map(|Extension(u)| u.email.clone())
        .filter(|e| !e.is_empty())
}

pub async fn create(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let dto = validate_create(&body)?;
    let performed_by = actor_email(&user);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let outcome = create_return_in_tx(
                conn,
                t,
                &CreateReturnInput {
                    order_id: dto.order_id.clone(),
                    typ: dto.typ.clone(),
                    items: dto.items.clone(),
                    reason: dto.reason.clone(),
                    source: dto.source.clone(),
                    courier: dto.courier.clone(),
                    courier_return_id: dto.courier_return_id.clone(),
                    courier_status: dto.courier_status.clone(),
                    exchange_order_id: dto.exchange_order_id.clone(),
                    shipping_adjustment: dto.shipping_adjustment,
                    discount_adjustment: dto.discount_adjustment,
                    mark_original_delivered: dto.mark_original_delivered,
                    performed_by: performed_by.clone(),
                },
            )
            .await
            .map_err(ApiError)?;
            Ok::<_, ApiError>(outcome.ret)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn mark_received(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let items_raw = validate_mark_received(&body)?;
    let performed_by = actor_email(&user);
    // load() first (Node): not-found before any validation of items.
    let loaded = with_tenant(&s.db, t, ro(), |conn| {
        let p1 = p1.clone();
        Box::pin(async move {
            let r: Option<(String, String, Option<String>, String, Value, bool)> = sqlx::query_as(
                r#"SELECT status::text,type::text,courier,"orderId",items,
                              "stockReconciled"
                       FROM "Return" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    let Some((status, return_type, courier, order_id, stored_items, reconciled)) = loaded else {
        return Err(ApiError::not_found(format!("Return not found: {p1}")));
    };
    if status == "CLOSED" {
        return Err(ApiError::bad("Return is CLOSED — cannot restock"));
    }
    let restocked = if reconciled || status == "RESTOCKED" {
        // Idempotent: already-restocked row returns as-is.
        let sql = format!(
            r#"SELECT {} AS j FROM "Return" r
               WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#,
            repo::RETURN_JSON
        );
        with_tenant(&s.db, t, ro(), |conn| {
            let p1 = p1.clone();
            Box::pin(async move {
                let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&p1)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                r.map(|x| x.0)
                    .ok_or_else(|| ApiError::not_found(format!("Return not found: {p1}")))
            })
        })
        .await?
    } else {
        let effective = match &items_raw {
            Some(v) => core::validate_items_shape(v).map_err(ApiError)?,
            None => core::validate_items_shape(&stored_items).map_err(ApiError)?,
        };
        if effective.is_empty() {
            return Err(ApiError::bad(
                "Return item quantities are unknown — provide items (the courier never reports the split)",
            ));
        }
        with_tenant(&s.db, t, TxOptions::default(), |conn| {
            let p1 = p1.clone();
            let performed_by = performed_by.clone();
            Box::pin(async move {
                restore_stock_for_return_tx(
                    conn,
                    t,
                    &p1,
                    Some(effective),
                    performed_by.as_deref(),
                    None,
                )
                .await
                .map_err(ApiError)
            })
        })
        .await?
    };
    // Dispatch follows the Return type (separate tx, Node order).
    if return_type == "FULL" || return_type == "PARTIAL" {
        let dispatch_status = if return_type == "FULL" {
            "RETURNED"
        } else {
            "PARTIAL"
        };
        with_tenant(&s.db, t, TxOptions::default(), |conn| {
            let order_id = order_id.clone();
            let courier = courier.clone();
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "Dispatch" AS d SET status=$3::"DispatchStatus",
                         "updatedAt"=(now() AT TIME ZONE 'UTC')
                       WHERE d.tenant_id=$1::uuid AND d."orderId"=$2
                         AND ($4::text IS NULL OR d.courier::text=$4)"#,
                )
                .bind(t)
                .bind(&order_id)
                .bind(dispatch_status)
                .bind(&courier)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    }
    Ok(Json(restocked))
}

pub async fn mark_damaged(
    State(s): State<ReturnsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let requested = validate_mark_damaged(&body)?;
    let performed_by = actor_email(&user);
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        let p1 = p1.clone();
        let performed_by = performed_by.clone();
        Box::pin(async move {
            // load() + gates (Node markDamaged order).
            let ret: Option<(String, bool, Value, String, Option<String>)> =
                sqlx::query_as(
                    r#"SELECT status::text,"stockReconciled",items,"orderId","displayId"
                       FROM "Return" WHERE tenant_id=$1::uuid AND id=$2
                       FOR UPDATE"#,
                )
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let Some((status, reconciled, items_json, order_id, display_id)) = ret else {
                return Err(ApiError::not_found(format!("Return not found: {p1}")));
            };
            if status == "CLOSED" {
                return Err(ApiError::bad(
                    "Return is CLOSED — damage cannot be recorded.",
                ));
            }
            if !reconciled && status != "RESTOCKED" {
                return Err(ApiError::bad(
                    "Receive this return before marking any received unit damaged.",
                ));
            }
            if requested.is_empty() {
                return Err(ApiError::bad(
                    "Select at least one received unit to mark damaged.",
                ));
            }
            let mut rows: Vec<core::ReturnItem> = items_json
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .map(|it| core::ReturnItem {
                            product_id: it
                                .get("productId")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            variant_id: it
                                .get("variantId")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            quantity: it
                                .get("quantity")
                                .and_then(Value::as_f64)
                                .unwrap_or(0.0) as i64,
                            damaged_quantity: it
                                .get("damagedQuantity")
                                .and_then(Value::as_f64)
                                .unwrap_or(0.0) as i64,
                            damage_log: it
                                .get("damageLog")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default(),
                            warehouse_id: it
                                .get("warehouseId")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let now = core::now_iso();
            let mut touched_qty = 0i64;
            for (product_id, variant_id, quantity) in &requested {
                let qty = *quantity;
                let idx = rows.iter().position(|r| {
                    &r.product_id == product_id && &r.variant_id == variant_id
                });
                let Some(idx) = idx else {
                    return Err(ApiError::bad(format!(
                        "Product {product_id} is not part of this return."
                    )));
                };
                let remaining = rows[idx].quantity - rows[idx].damaged_quantity;
                if qty <= 0 || qty > remaining {
                    return Err(ApiError::bad(format!(
                        "Cannot mark {qty} damaged — only {} good unit(s) remain on this line.",
                        remaining.max(0)
                    )));
                }
                let warehouse_id = rows[idx].warehouse_id.clone();
                core::damage_write_off(
                    conn,
                    t,
                    product_id,
                    variant_id.as_deref(),
                    qty,
                    warehouse_id.as_deref(),
                    &format!("damage-{}", display_id.as_deref().unwrap_or(&p1)),
                    performed_by.as_deref(),
                )
                .await
                .map_err(ApiError)?;
                rows[idx].damaged_quantity += qty;
                rows[idx].damage_log.push(json!({
                    "qty": qty, "at": now, "phase": "later",
                    "by": performed_by,
                }));
                touched_qty += qty;
            }
            let items_out =
                Value::Array(rows.iter().map(core::ReturnItem::to_json).collect()).to_string();
            let sql = format!(
                r#"UPDATE "Return" AS r SET items=$3::jsonb,
                     "updatedAt"=(now() AT TIME ZONE 'UTC')
                   WHERE r.tenant_id=$1::uuid AND r.id=$2
                   RETURNING {} AS j"#,
                repo::RETURN_JSON
            );
            let (updated,): (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(&items_out)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let order_status: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT s.name FROM "Order" o
                   LEFT JOIN "OrderStatus" s ON s.id=o."statusId"
                     AND s.tenant_id=$1::uuid
                   WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&order_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let status_name = order_status
                .and_then(|r| r.0)
                .unwrap_or_else(|| "Unknown".into());
            let entry = json!({
                "status": status_name, "oldStatus": status_name,
                "timestamp": now,
                "note": format!(
                    "Marked {touched_qty} unit(s) damaged from return {}; sellable stock written off.",
                    display_id.as_deref().unwrap_or(&p1)
                ),
                "performedBy": performed_by,
            });
            core::append_timeline(conn, t, &order_id, &[entry])
                .await
                .map_err(ApiError)?;
            Ok::<_, ApiError>(updated)
        })
    })
    .await?;
    Ok(Json(out))
}
