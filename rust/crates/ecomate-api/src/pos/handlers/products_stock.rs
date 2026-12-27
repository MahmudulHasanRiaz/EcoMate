use super::*;

fn products_list_sql() -> String {
    format!(
        "SELECT ({}||jsonb_build_object(\
         'price',COALESCE(p.\"salePrice\",p.\"basePrice\")::text,\
         'managedStockQuantity',p.stock,\
         'variants',COALESCE((SELECT jsonb_agg(\
           ((to_jsonb(v)-'tenant_id')||jsonb_build_object(\
             'managedStockQuantity',v.stock,\
             'attributeValues',COALESCE((SELECT jsonb_agg(jsonb_build_object(\
                 'attributeValue',CASE WHEN av.id IS NULL THEN NULL ELSE \
                   jsonb_build_object('id',av.id,'value',av.value,\
                     'attribute',CASE WHEN a.id IS NULL THEN NULL ELSE \
                       jsonb_build_object('id',a.id,'name',a.name) END) END)\
                 ORDER BY av.\"attributeId\",av.\"sortOrder\",pvav.id)\
               FROM \"ProductVariantAttributeValue\" pvav \
               LEFT JOIN \"AttributeValue\" av ON av.id=pvav.\"attributeValueId\" AND av.tenant_id=v.tenant_id \
               LEFT JOIN \"Attribute\" a ON a.id=av.\"attributeId\" AND a.tenant_id=v.tenant_id \
               WHERE pvav.tenant_id=v.tenant_id AND pvav.\"variantId\"=v.id),'[]'::jsonb)))\
           ORDER BY v.\"sortOrder\",v.id)\
           FROM \"ProductVariant\" v WHERE v.\"productId\"=p.id AND v.tenant_id=p.tenant_id),'[]'::jsonb),\
         'showroomStock',COALESCE((SELECT sum(pi.quantity-pi.\"reservedQuantity\") \
           FROM \"PhysicalInventory\" pi WHERE pi.tenant_id=$1::uuid \
             AND pi.\"productId\"=p.id),0))) AS j, \
         count(*) OVER() AS total \
         FROM \"Product\" p WHERE p.tenant_id=$1::uuid \
         AND p.\"isActive\"=true AND p.status<>'draft' \
         AND ($2::text IS NULL OR p.name ILIKE $2 ESCAPE '\\' OR p.sku ILIKE $2 ESCAPE '\\') \
         AND ($3::text IS NULL OR p.\"categoryId\"=$3) \
         AND ($4::text IS NULL OR p.sku=$4 OR EXISTS(SELECT 1 FROM \"ProductVariant\" v \
           WHERE v.tenant_id=p.tenant_id AND v.\"productId\"=p.id AND v.sku=$4)) \
         ORDER BY p.name ASC, p.id ASC LIMIT $5 OFFSET $6",
        repo::jrow("p")
    )
}

pub async fn products_list(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ProductListQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let pg: i64 = q
        .page
        .as_deref()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
        .max(1);
    let per: i64 = q
        .per_page
        .as_deref()
        .and_then(|v| v.parse().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let pat = q
        .search
        .as_ref()
        .map(|x| format!("%{}%", repo::escape_like(x)));
    let (cat, barcode, _showroom) = (
        q.category_id.clone(),
        q.barcode.clone(),
        q.showroom_id.clone(),
    );
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            // Product has basePrice/salePrice (no `price`, no `barcode`
            // column — referencing either made every POS product load
            // a 500 the terminal mislabelled "offline"). Barcode scan
            // matches product or variant SKU. Variants ride along so
            // variable products open the variant picker, not a
            // simple sale at the parent price.
            let sql = products_list_sql();
            let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(pat)
                .bind(cat)
                .bind(barcode)
                .bind(per)
                .bind((pg - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>(
                json!({"data":rows.into_iter().map(|r|r.0).collect::<Vec<_>>(),
                "meta":repo::meta(total,pg,per)}),
            )
        })
    })
    .await?;
    Ok(Json(out))
}

async fn availability(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    product_id: &str,
    variant_id: &Option<String>,
    showroom_id: &str,
) -> Result<Value, ApiError> {
    let mode: Option<(Option<String>,)> = sqlx::query_as(
        "SELECT \"availabilityMode\"::text FROM \"Product\" \
         WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(t)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let mode = mode
        .and_then(|r| r.0)
        .unwrap_or_else(|| "MANAGED_STOCK".into());
    let (stock, reserved): (i64, i64) = match mode.as_str() {
        "ALWAYS_IN_STOCK" => (999_999, 0),
        "ALWAYS_OUT_OF_STOCK" => (0, 0),
        "MANAGED_STOCK" => {
            let row: (i64, i64) = sqlx::query_as(
                "SELECT COALESCE(sum(quantity),0)::bigint, \
                 COALESCE(sum(\"reservedQuantity\"),0)::bigint \
                 FROM \"ManagedStock\" WHERE tenant_id=$1::uuid AND \"productId\"=$2 \
                 AND ($3::text IS NULL OR \"variantId\"=$3)",
            )
            .bind(t)
            .bind(product_id)
            .bind(variant_id)
            .fetch_one(&mut *conn)
            .await
            .unwrap_or((0, 0));
            row
        }
        _ => {
            let row: (i64, i64) = sqlx::query_as(
                "SELECT COALESCE(sum(quantity),0)::bigint, \
                 COALESCE(sum(\"reservedQuantity\"),0)::bigint \
                 FROM \"PhysicalInventory\" WHERE tenant_id=$1::uuid AND \"productId\"=$2 \
                 AND ($3::text IS NULL OR \"variantId\"=$3)",
            )
            .bind(t)
            .bind(product_id)
            .bind(variant_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            row
        }
    };
    let network: Vec<Value> = if mode == "INVENTORY_CONTROLLED" {
        let rows: Vec<(Value,)> = sqlx::query_as(
            "SELECT jsonb_build_object('warehouseId',NULL,'warehouseName',NULL,'stock',sum(pi.quantity),'reserved',sum(pi.\"reservedQuantity\"),'available',sum(pi.quantity-pi.\"reservedQuantity\")) AS j FROM \"PhysicalInventory\" pi WHERE pi.tenant_id=$1::uuid AND pi.\"productId\"=$2 AND ($3::text IS NULL OR pi.\"variantId\"=$3) HAVING sum(pi.quantity-pi.\"reservedQuantity\")>0",
        )
        .bind(t)
        .bind(product_id)
        .bind(showroom_id)
        .bind(variant_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        rows.into_iter().map(|r| r.0).collect()
    } else {
        Vec::new()
    };
    Ok(json!({"productId":product_id,"variantId":variant_id,
        "currentShowroom":{"warehouseId":showroom_id,"stock":stock,
            "reserved":reserved,"available":stock-reserved},
        "network":network}))
}

pub async fn product_availability(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<AvailabilityQuery>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let showroom = q.showroom_id.clone().unwrap_or_default();
    if showroom.is_empty() {
        return Err(ApiError::bad("showroomId required"));
    }
    let variant = q.variant_id.clone();
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move { availability(conn, t, &id, &variant, &showroom).await })
    })
    .await?;
    Ok(Json(out))
}

pub async fn validate_stock(
    State(s): State<PosState>,
    ctx: Option<Extension<TenantContext>>,
    headers: HeaderMap,
    Json(d): Json<ValidateStockDto>,
) -> HandlerResult {
    let t = repo::tenant(&ctx)?;
    let session_id = session_header(&headers)?;
    let items = d.items.unwrap_or_default();
    let out = with_tenant(&s.db, t, repo::ro(), |conn| {
        Box::pin(async move {
            let showroom = repo::session_showroom(conn, t, &session_id).await?;
            let mut results = Vec::new();
            let mut all_valid = true;
            for item in &items {
                let product_id = match (&item.product_id, &item.variant_id) {
                    (Some(p), _) => Some(p.clone()),
                    (None, Some(v)) => {
                        let row: Option<(String,)> = sqlx::query_as(
                            "SELECT \"productId\" FROM \"ProductVariant\" \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(v)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        row.map(|r| r.0)
                    }
                    _ => None,
                };
                let qty = item.quantity.unwrap_or(0);
                let avail = match &product_id {
                    Some(pid) => availability(conn, t, pid, &item.variant_id, &showroom).await?,
                    None => json!({"currentShowroom":{"stock":0,"reserved":0,"available":0}}),
                };
                let available = avail["currentShowroom"]["available"].as_i64().unwrap_or(0);
                let valid = available >= qty;
                if !valid {
                    all_valid = false;
                }
                results.push(json!({"productId":product_id,"variantId":item.variant_id,
                    "requestedQuantity":qty,"currentStock":avail["currentShowroom"]["stock"],
                    "currentAvailable":available,"valid":valid,
                    "reason":if valid {Value::Null} else {json!("Insufficient stock")}}));
            }
            Ok::<_, ApiError>(json!({"valid":all_valid,"items":results}))
        })
    })
    .await?;
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::products_list_sql;

    #[test]
    fn products_sql_tokens_do_not_merge_across_line_continuations() {
        // Rust `\` line continuations strip the newline AND leading
        // whitespace: `pvav\` + `LEFT JOIN` became `pvavLEFT JOIN`,
        // a Postgres syntax error on every POS product load.
        let sql = products_list_sql();
        for merged in ["pvavLEFT", "tenant_idLEFT", "tenant_idWHERE"] {
            assert!(!sql.contains(merged), "merged token {merged} in: {sql}");
        }
        assert!(sql.contains("pvav LEFT JOIN"));
        assert!(sql.contains("v.tenant_id LEFT JOIN"));
        assert!(sql.contains("v.tenant_id WHERE"));
    }
}
