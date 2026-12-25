//! Catalog write handlers (wave 2): product PUT/draft/bulk/variants,
//! category tree/menu/PUT, brand PUT, tag get/PUT/bulk/merge/facets,
//! attribute + value CRUD, size-chart CRUD, combo write.
//! Node messages exact where extracted (main 69d487c services).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::catalog::{cartesian, generated_variant_sku, publish_draft_error, slugify};
use rust_decimal::Decimal;
use serde_json::{Value, json};

use super::dto::{ApiError, WriteBody};
use super::handlers::{CatalogState, HandlerResult, tenant_uuid_pub};
use super::repo;
use super::repo_write::{self as rw};
use crate::tenant_middleware::TenantContext;

/// Entity ids are TEXT in DDL (Prisma uuid() client-side; may be
/// cuid) — accept any non-empty trimmed string, never Uuid-parse.
pub(super) fn parse_id(id: &str, entity: &str) -> Result<String, ApiError> {
    let id = id.trim();
    if id.is_empty() {
        return Err(ApiError::not_found(entity));
    }
    Ok(id.to_string())
}

/// String id list from a body array key; empties/non-strings dropped.
fn string_ids(body: &Value, key: &str) -> Vec<String> {
    body.get(key)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn ids_from(body: &Value) -> Vec<String> {
    string_ids(body, "ids")
}

fn dec(body: &Value, key: &str) -> Option<Decimal> {
    body.get(key).and_then(|v| match v {
        Value::Number(n) => n.to_string().parse().ok(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    })
}

/// PUT /api/products/:id — patch + slug conflict + effective price.
pub async fn update_product(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            if let Some(slug) = body.get("slug").and_then(Value::as_str)
                && rw::slug_taken(conn, tenant_id, slug, Some(&id)).await?
            {
                return Err(ApiError::slug_exists());
            }
            let row =
                rw::patch_row(conn, "\"Product\"", tenant_id, &id, &body, rw::PRODUCT_COLS).await?;
            if row.is_none() {
                return Ok::<_, ApiError>(None);
            }
            rw::sync_effective_price(conn, tenant_id, &id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Product"))?;
    Ok(Json(updated))
}

/// POST /api/products/draft — status draft, isActive false,
/// name default 'Untitled Draft', unique slug (Node createDraft).
pub async fn create_draft(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(mut body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    if body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        body["name"] = json!("Untitled Draft");
    }
    let base_slug = body
        .get("slug")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| slugify(body["name"].as_str().unwrap_or("draft")));
    body["status"] = json!("draft");
    body["isActive"] = json!(false);
    if body.get("basePrice").is_none() {
        body["basePrice"] = json!(0);
    }
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let mut slug = base_slug.clone();
            let mut n = 2;
            while rw::slug_taken(conn, tenant_id, &slug, None).await? {
                slug = format!("{base_slug}-{n}");
                n += 1;
            }
            body["slug"] = json!(slug);
            let row = rw::insert_row(
                conn,
                "\"Product\"",
                tenant_id,
                &body,
                rw::PRODUCT_COLS,
                true,
            )
            .await?;
            let id = row["id"].as_str().unwrap_or_default().to_string();
            rw::sync_effective_price(conn, tenant_id, &id)
                .await
                .map(|r| {
                    r.unwrap_or_else(|| {
                        let mut row = row;
                        repo::shape_product(&mut row);
                        row
                    })
                })
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/products/draft/:id — draft only (Node message).
pub async fn update_draft(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let existing = repo::product_by_id(conn, tenant_id, &id).await?;
            let Some(existing) = existing else {
                return Ok::<_, ApiError>(None);
            };
            if existing["status"].as_str() != Some("draft") {
                return Err(ApiError(HttpError::bad_request(
                    "Only draft products can be saved with the draft endpoint",
                )));
            }
            rw::patch_row(conn, "\"Product\"", tenant_id, &id, &body, rw::PRODUCT_COLS).await?;
            rw::sync_effective_price(conn, tenant_id, &id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Product"))?;
    Ok(Json(updated))
}

/// POST /api/products/draft/:id/publish — validation gates exact,
/// then status active + isActive true.
pub async fn publish_draft(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(mut body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    let published = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let existing = repo::product_by_id(conn, tenant_id, &id).await?;
            let Some(existing) = existing else {
                return Ok::<_, ApiError>(None);
            };
            if existing["status"].as_str() != Some("draft") {
                return Err(ApiError(HttpError::bad_request("Product is not a draft")));
            }
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(existing["name"].as_str().unwrap_or_default())
                .to_string();
            let base = dec(&body, "basePrice")
                .or_else(|| existing["basePrice"].as_str().and_then(|s| s.parse().ok()))
                .unwrap_or(Decimal::ZERO);
            let sale = dec(&body, "salePrice")
                .or_else(|| existing["salePrice"].as_str().and_then(|s| s.parse().ok()));
            let ty = body
                .get("type")
                .and_then(Value::as_str)
                .or(existing["type"].as_str())
                .map(str::to_string);
            let variant_count = existing["variants"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0);
            if let Some(msg) = publish_draft_error(&name, base, sale, ty.as_deref(), variant_count)
            {
                return Err(ApiError(HttpError::bad_request(msg)));
            }
            body["status"] = json!("active");
            body["isActive"] = json!(true);
            rw::patch_row(conn, "\"Product\"", tenant_id, &id, &body, rw::PRODUCT_COLS).await?;
            rw::sync_effective_price(conn, tenant_id, &id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Product"))?;
    Ok(Json(published))
}

/// POST /api/products/bulk/delete {ids} -> {success,failed,errors}
pub async fn bulk_delete_products(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let ids = ids_from(&body);
    let total = ids.len() as i64;
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { rw::delete_products(conn, tenant_id, &ids).await })
    })
    .await?;
    Ok(Json(json!({
        "success": deleted, "failed": total - deleted, "errors": []
    })))
}

/// POST /api/products/bulk/update {ids, data}
pub async fn bulk_update_products(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let ids = ids_from(&body);
    let data = body.get("data").cloned().unwrap_or(json!({}));
    let mut success = 0i64;
    let mut errors = Vec::new();
    for id in &ids {
        let data = data.clone();
        let patch_id = id.clone();
        let r = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
            Box::pin(async move {
                rw::patch_row(
                    conn,
                    "\"Product\"",
                    tenant_id,
                    &patch_id,
                    &data,
                    rw::PRODUCT_COLS,
                )
                .await
            })
        })
        .await;
        match r {
            Ok(Some(_)) => success += 1,
            Ok(None) => errors.push(format!("{id}: Product not found")),
            Err(e) => errors.push(format!("{id}: {}", e.0.message)),
        }
    }
    Ok(Json(json!({
        "success": success, "failed": errors.len(), "errors": errors
    })))
}

/// POST /api/products/:id/variants/generate
pub async fn generate_variants(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    let attribute_ids: Vec<String> = string_ids(&body, "attributeIds");
    let value_ids: Option<Vec<String>> = body
        .get("attributeValueIds")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .map(|_| string_ids(&body, "attributeValueIds"));
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let product = repo::product_by_id(conn, tenant_id, &id).await?;
            let Some(product) = product else { return Ok(None) };
            if rw::variant_has_orders(conn, tenant_id, Some(&id), None).await? {
                return Err(ApiError(HttpError::bad_request(
                    "Cannot regenerate variants — product has existing orders linked to current variants.",
                )));
            }
            let values = rw::attribute_values(conn, tenant_id, &attribute_ids, value_ids.as_deref()).await?;
            // Group by attributeId preserving attributeIds order.
            let mut groups: Vec<Vec<(String, String)>> = Vec::new();
            for aid in &attribute_ids {
                let group: Vec<(String, String)> = values.iter()
                    .filter(|(_, a, _)| a == aid)
                    .map(|(vid, _, v)| (vid.clone(), v.clone()))
                    .collect();
                if !group.is_empty() { groups.push(group); }
            }
            let combos = cartesian(&groups);
            if combos.len() > 500 {
                return Err(ApiError(HttpError::bad_request(
                    "Too many variant combinations (max 500) — narrow the attribute selection",
                )));
            }
            rw::delete_variants(conn, tenant_id, &id, None).await?;
            let base = product["basePrice"].as_str().and_then(|s| s.parse::<Decimal>().ok());
            for (i, combo) in combos.iter().enumerate() {
                let names: Vec<&str> = combo.iter().map(|(_, v)| v.as_str()).collect();
                let sku = generated_variant_sku(product["sku"].as_str(), &names);
                let av_ids: Vec<String> = combo.iter().map(|(vid, _)| vid.clone()).collect();
                rw::insert_variant(
                    conn, tenant_id, &id, &sku, i as i64,
                    dec(&body, "defaultPrice").or(base),
                    dec(&body, "defaultSalePrice"),
                    dec(&body, "defaultStandardCost"),
                    body.get("defaultManagedStockQuantity").and_then(Value::as_i64).unwrap_or(0),
                    &av_ids,
                ).await?;
            }
            if !combos.is_empty() {
                rw::patch_row(conn, "\"Product\"", tenant_id, &id,
                    &json!({"type": "variable", "managedStockQuantity": 0}), rw::PRODUCT_COLS).await?;
            }
            rw::sync_effective_price(conn, tenant_id, &id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Product"))?;
    Ok(Json(updated))
}

/// PUT /api/products/:id/variants/:variantId
pub async fn update_variant(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, variant_id)): Path<(String, String)>,
    Json(mut body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    let variant_id = parse_id(&variant_id, "Variant")?;
    if body.get("managedStockQuantity").is_some() {
        return Err(ApiError(HttpError::bad_request(
            "Variant stock cannot be edited directly. Use Inventory > Adjust Stock to change stock levels.",
        )));
    }
    // Node: images-only write syncs image = images[0] ?? null.
    if body.get("images").is_some() && body.get("image").is_none() {
        body["image"] = body["images"]
            .as_array()
            .and_then(|a| a.first().cloned())
            .unwrap_or(Value::Null);
    }
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            if rw::variant_of(conn, tenant_id, &id, &variant_id)
                .await?
                .is_none()
            {
                return Ok::<_, ApiError>(None);
            }
            let mut row = rw::patch_row(
                conn,
                "\"ProductVariant\"",
                tenant_id,
                &variant_id,
                &body,
                rw::VARIANT_COLS,
            )
            .await?;
            let product = rw::sync_effective_price(conn, tenant_id, &id).await?;
            if let Some(v) = row.as_mut() {
                // Node variant row: managedStockQuantity, not stock.
                let mode = product
                    .as_ref()
                    .and_then(|p| p["availabilityMode"].as_str())
                    .unwrap_or("MANAGED_STOCK")
                    .to_string();
                repo::shape_variant(v, &mode);
            }
            Ok(row)
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Variant"))?;
    Ok(Json(updated))
}

/// PUT /api/products/:id/variants/reorder {orderedIds}
pub async fn reorder_variants(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    let ordered: Vec<String> = string_ids(&body, "orderedIds");
    let product = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            rw::reorder_variants(conn, tenant_id, &id, &ordered).await?;
            repo::product_by_id(conn, tenant_id, &id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Product"))?;
    Ok(Json(product))
}

/// DELETE /api/products/:id/variants (all)
pub async fn delete_all_variants(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            if rw::variant_has_orders(conn, tenant_id, Some(&id), None).await? {
                return Err(ApiError(HttpError::bad_request(
                    "Cannot remove variants — product has existing orders linked to current variants.",
                )));
            }
            rw::delete_variants(conn, tenant_id, &id, None).await?;
            rw::patch_row(conn, "\"Product\"", tenant_id, &id,
                &json!({"type": "simple", "managedStockQuantity": 0}), rw::PRODUCT_COLS).await?;
            rw::sync_effective_price(conn, tenant_id, &id).await?;
            Ok(())
        })
    })
    .await?;
    Ok(Json(
        json!({ "message": "All variants removed. Product reset to simple type." }),
    ))
}

/// DELETE /api/products/:id/variants/:variantId
pub async fn delete_variant(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path((id, variant_id)): Path<(String, String)>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Product")?;
    let variant_id = parse_id(&variant_id, "Variant")?;
    with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            if rw::variant_of(conn, tenant_id, &id, &variant_id)
                .await?
                .is_none()
            {
                return Err(ApiError::not_found("Variant"));
            }
            if rw::variant_has_orders(conn, tenant_id, None, Some(&variant_id)).await? {
                return Err(ApiError(HttpError::bad_request(
                    "Cannot delete variant — it has existing orders.",
                )));
            }
            rw::delete_variants(conn, tenant_id, &id, Some(&variant_id)).await?;
            rw::sync_effective_price(conn, tenant_id, &id).await?;
            Ok(())
        })
    })
    .await?;
    Ok(Json(json!({ "message": "Variant deleted" })))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::{ids_from, parse_id};
    use serde_json::json;

    #[test]
    fn parse_id_accepts_cuid_and_uuid_text() {
        assert_eq!(
            parse_id("clx7k2abc0001xyz", "Product").unwrap(),
            "clx7k2abc0001xyz"
        );
        assert_eq!(
            parse_id("550e8400-e29b-41d4-a716-446655440000", "Product").unwrap(),
            "550e8400-e29b-41d4-a716-446655440000"
        );
        assert_eq!(
            parse_id("  cuid-with-space  ", "Product").unwrap(),
            "cuid-with-space"
        );
    }

    #[test]
    fn parse_id_rejects_empty() {
        assert!(parse_id("", "Product").is_err());
        assert!(parse_id("   ", "Product").is_err());
    }

    #[test]
    fn ids_from_keeps_text_ids_drops_empty_and_non_string() {
        let body = json!({"ids": ["clx1", "", "  ", 42, null, " clx2 "]});
        assert_eq!(
            ids_from(&body),
            vec!["clx1".to_string(), "clx2".to_string()]
        );
        assert!(ids_from(&json!({})).is_empty());
    }
}
