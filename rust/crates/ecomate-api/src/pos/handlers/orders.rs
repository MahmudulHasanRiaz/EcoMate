use super::*;

pub async fn order_get(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let session_id = session_header(&headers)?;
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let showroom = repo::session_showroom(conn, t, &session_id).await?;
            let sql = format!(
                "SELECT ({}||jsonb_build_object(\
                 'items',COALESCE((SELECT jsonb_agg(({}||jsonb_build_object(\
                   'product',CASE WHEN pr.id IS NULL THEN NULL ELSE jsonb_build_object('name',pr.name,'sku',pr.sku) END)) \
                   ORDER BY i.\"createdAt\") FROM \"OrderItem\" i \
                   LEFT JOIN \"Product\" pr ON pr.id=i.\"productId\" AND pr.tenant_id=$1::uuid \
                   WHERE i.tenant_id=$1::uuid AND i.\"orderId\"=o.id),'[]'::jsonb),\
                 'payments',COALESCE((SELECT jsonb_agg({} ORDER BY p.\"createdAt\") \
                   FROM \"OrderPayment\" p WHERE p.tenant_id=$1::uuid AND p.\"orderId\"=o.id),'[]'::jsonb),\
                 'status',CASE WHEN st.id IS NULL THEN NULL ELSE jsonb_build_object('name',st.name) END)) AS j \
                 FROM \"Order\" o \
                 LEFT JOIN \"PosSession\" ps ON ps.id=o.\"posSessionId\" AND ps.tenant_id=$1::uuid \
                 LEFT JOIN \"OrderStatus\" st ON st.id=o.\"statusId\" AND st.tenant_id=$1::uuid \
                 WHERE o.tenant_id=$1::uuid AND o.id=$2 AND o.source::text='POS' \
                   AND o.\"trashedAt\" IS NULL AND ps.\"showroomId\"=$3",
                repo::jrow("o"),
                repo::jrow("i"),
                repo::jrow("p")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&showroom)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("POS order not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn transfer_create(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Json(d): Json<TransferDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let session_id = session_header(&headers)?;
    let cashier = user.map(|Extension(u)| u.user_id).unwrap_or_default();
    let items = d.items.unwrap_or_default();
    if items.is_empty() {
        return Err(ApiError::bad("items required"));
    }
    let out = with_tenant(&s.db, t, repo::rw(), |conn| {
        Box::pin(async move {
            let showroom = repo::session_showroom(conn, t, &session_id).await?;
            for item in &items {
                let pid = item.product_id.clone().unwrap_or_default();
                let src = item.source_warehouse_id.clone().unwrap_or_default();
                let qty = item.quantity.unwrap_or(0);
                let (available,): (i64,) = sqlx::query_as(
                    "SELECT COALESCE(sum(quantity-\"reservedQuantity\"),0)::bigint \
                     FROM \"PhysicalInventory\" WHERE tenant_id=$1::uuid \
                     AND \"productId\"=$2 AND \"warehouseId\"=$3 \
                     AND ($4::text IS NULL OR \"variantId\"=$4)",
                )
                .bind(t)
                .bind(&pid)
                .bind(&src)
                .bind(&item.variant_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if available < qty {
                    return Err(ApiError::bad(format!(
                        "Insufficient stock at source warehouse for product {pid}"
                    )));
                }
            }
            let header_id = repo::new_id();
            sqlx::query(
                "INSERT INTO \"StockTransfer\" (tenant_id,id,\"fromWarehouseId\",\
                 \"toWarehouseId\",status,\"requestedById\",\"orderId\",\
                 \"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,'REQUESTED',$5,$6,now(),now())",
            )
            .bind(t)
            .bind(&header_id)
            .bind(items[0].source_warehouse_id.clone())
            .bind(&showroom)
            .bind(&cashier)
            .bind(&d.order_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            for item in &items {
                sqlx::query(
                    "INSERT INTO \"StockTransferItem\" (tenant_id,id,\"transferId\",\
                     \"productId\",\"variantId\",quantity,\"createdAt\",\"updatedAt\") \
                     VALUES ($1::uuid,$2,$3,$4,$5,$6,now(),now())",
                )
                .bind(t)
                .bind(repo::new_id())
                .bind(&header_id)
                .bind(&item.product_id)
                .bind(&item.variant_id)
                .bind(item.quantity.unwrap_or(0))
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            let sql = format!(
                "SELECT ({}||jsonb_build_object('items',COALESCE((\
                 SELECT jsonb_agg({}) FROM \"StockTransferItem\" i \
                 WHERE i.tenant_id=$1::uuid AND i.\"transferId\"=h.id),'[]'::jsonb))) AS j \
                 FROM \"StockTransfer\" h WHERE h.tenant_id=$1::uuid AND h.id=$2",
                repo::jrow("h"),
                repo::jrow("i")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&header_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0).unwrap_or(Value::Null))
        })
    })
    .await?;
    Ok(Json(out))
}

/// Sale create: exact maths + full-discount guard real;
/// stock/order/payment/journal/commission tx leg honest 501.
pub async fn order_create(
    State(_s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    headers: HeaderMap,
    Json(d): Json<PosOrderDto>,
) -> HandlerResult {
    let _t = repo::tenant(&ctx)?;
    let _session = session_header(&headers)?;
    let discount = dec_text(&d.discount).unwrap_or_else(|| "0".into());
    if d.discount_type.as_deref() == Some("percentage") && discount == "100" {
        let allowed = user
            .as_ref()
            .map(|Extension(u)| {
                u.permissions.iter().any(|p| p == "apply_discounts")
                    || matches!(
                        u.role,
                        crate::guard::UserRole::Admin | crate::guard::UserRole::Superadmin
                    )
            })
            .unwrap_or(false);
        if !allowed {
            return Err(ApiError::forbidden(
                "A full discount needs an admin or the Apply Discounts permission",
            ));
        }
    }
    let items = d.items.unwrap_or_default();
    if items.is_empty() {
        return Err(ApiError::bad("items must contain at least 1 element"));
    }
    let mut lines = Vec::new();
    for item in &items {
        let price = dec_text(&item.price).unwrap_or_else(|| "0".into());
        let line_discount = dec_text(&item.discount).unwrap_or_else(|| "0".into());
        lines.push(SaleLine {
            item_id: item
                .product_id
                .clone()
                .or_else(|| item.variant_id.clone())
                .unwrap_or_default(),
            unit_price: Decimal::from_str(&price)
                .map_err(|_| ApiError::bad("price must be a valid decimal"))?,
            quantity: item.quantity.unwrap_or(0),
            discount: Decimal::from_str(&line_discount)
                .map_err(|_| ApiError::bad("discount must be a valid decimal"))?,
        });
    }
    let order_discount = if d.discount_type.as_deref() == Some("percentage") {
        Decimal::ZERO
    } else {
        Decimal::from_str(&discount)
            .map_err(|_| ApiError::bad("discount must be a valid decimal"))?
    };
    let totals = sale_totals(&lines, order_discount).map_err(|e| ApiError::bad(e.to_string()))?;
    let mut payments = Vec::new();
    for p in d.payments.as_deref().unwrap_or(&[]) {
        payments.push(PosPayment {
            method: p.method.clone().unwrap_or_default(),
            amount: Decimal::from_str(&dec_text(&p.amount).unwrap_or_else(|| "0".into()))
                .map_err(|_| ApiError::bad("amount must be a valid decimal"))?,
        });
    }
    validate_payments_exact(&payments, totals.total).map_err(|e| ApiError::bad(e.to_string()))?;
    Err(ApiError::not_yet(
        "pos sale-create tx leg (stock deduct + order/payment/journal/commission)",
    ))
}
