//! Thin catalog handlers: extract -> tenant tx -> repo -> Node shape.
//! Guards (Roles/RequiresFeature/BillingArea) are enforced by the
//! guard layer lane; route table in mod.rs records each requirement.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::catalog::{
    clamp_page, clamp_per_page, effective_price, normalise_sort, normalize_slug, slugify,
    strip_public_product, validate_create_product,
};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, ProductListQuery, StaffContext, WriteBody};
use super::repo::{self, SimpleTable};
use super::repo_write::{self as rw};
use crate::tenant_middleware::TenantContext;
use crate::website_commerce;

/// Catalog handler state.
#[derive(Clone)]
pub struct CatalogState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
}

pub(super) fn tenant_uuid_pub(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

pub(super) fn read_opts_pub() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}

pub(super) fn is_staff(staff: &Option<Extension<StaffContext>>) -> bool {
    staff.as_ref().map(|Extension(s)| s.0).unwrap_or(false)
}

pub(super) type HandlerResult = Result<Json<Value>, ApiError>;

/// GET /api/products — Node meta shape {data, meta{total,page,
/// perPage,totalPages,nextCursor,hasMore}}; public rows stripped.
pub async fn list_products(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    staff: Option<Extension<StaffContext>>,
    Query(mut q): Query<ProductListQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    // Public list (search suggestions, archive, rails) must never
    // surface switch-OFF/draft products: without an explicit
    // isActive param the SQL ELSE branch only hid drafts, so
    // deactivated products leaked into storefront search while
    // their slug 404'd. Staff keep full filter control (admin
    // Published/Inactive/Draft tabs).
    if !is_staff(&staff) {
        q.is_active = Some("true".to_string());
        q.status = Some("active".to_string());
    }
    let page = clamp_page(q.page);
    let per_page = clamp_per_page(q.per_page);
    let (sort, ascending) = normalise_sort(q.sort.as_deref(), q.order.as_deref());
    let sort = sort.map(str::to_string);
    let staff = is_staff(&staff);
    // Phase 4: per-website visibility/price applies to public
    // reads only; staff always see the tenant catalogue.
    let website_id = if staff {
        None
    } else {
        website_commerce::resolve_context(ctx.as_ref().map(|Extension(c)| c)).map(|c| c.website_id)
    };
    let (mut data, total) = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move {
            repo::list_products(
                conn,
                tenant_id,
                &q,
                page,
                per_page,
                sort.as_deref(),
                ascending,
                website_id,
            )
            .await
        })
    })
    .await?;
    if !staff {
        data.iter_mut().for_each(strip_public_product);
    }
    let has_more = page * per_page < total;
    Ok(Json(json!({
        "data": data,
        "meta": {
            "total": total, "page": page, "perPage": per_page,
            "totalPages": (total + per_page - 1) / per_page,
            "nextCursor": if has_more { json!((page + 1).to_string()) } else { Value::Null },
            "hasMore": has_more,
        }
    })))
}

/// GET /api/products/:id
pub async fn get_product(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    // "Product".id is text (DDL): pass the path id through as text,
    // unknown ids 404 from the empty lookup like Node findOne.
    let product = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::product_by_id(conn, tenant_id, &id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Product"))?;
    Ok(Json(product))
}

/// GET /api/products/slug/:slug — public sees ACTIVE only.
pub async fn get_product_by_slug(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    staff: Option<Extension<StaffContext>>,
    Path(slug): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let staff = is_staff(&staff);
    let website_id = if staff {
        None
    } else {
        website_commerce::resolve_context(ctx.as_ref().map(|Extension(c)| c)).map(|c| c.website_id)
    };
    let mut product = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(
            async move { repo::product_by_slug(conn, tenant_id, &slug, staff, website_id).await },
        )
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Product"))?;
    if !staff {
        strip_public_product(&mut product);
    }
    Ok(Json(product))
}

/// GET /api/products/check-slug/:slug -> {available}
pub async fn check_slug(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(slug): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let available = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::slug_available(conn, tenant_id, &slug).await })
    })
    .await?;
    Ok(Json(json!({ "available": available })))
}

/// GET /api/products/check-sku/:sku?excludeId= -> {available}
#[derive(Debug, serde::Deserialize)]
pub struct CheckSkuQuery {
    /// Product id to exclude (edit flow).
    #[serde(rename = "excludeId")]
    pub exclude_id: Option<String>,
}

/// Handler for check-sku.
pub async fn check_sku(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(sku): Path<String>,
    Query(q): Query<CheckSkuQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    // excludeId is a text product id (DDL), never parsed as uuid:
    // a parse failure must not silently drop the exclusion.
    let exclude = q.exclude_id.clone();
    let available = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(
            async move { repo::sku_available(conn, tenant_id, &sku, exclude.as_deref()).await },
        )
    })
    .await?;
    Ok(Json(json!({ "available": available })))
}

/// Patch body promoting the merchant's own autosave draft on Create
/// (2026-12-31: Create conflicted with its own draft's slug).
/// `existing_status` is the draftId row's status (None = no such row
/// in this tenant); `slug_taken_by_other` excludes that row, so a
/// genuine other-product holder still conflicts.
pub fn promote_own_draft_body(
    body: &Value,
    existing_status: Option<&str>,
    slug_taken_by_other: bool,
) -> Result<Value, ApiError> {
    match existing_status {
        None => return Err(ApiError::not_found("Product")),
        Some("draft") => {}
        Some(_) => {
            return Err(ApiError(HttpError::bad_request("Product is not a draft")));
        }
    }
    if slug_taken_by_other {
        return Err(ApiError::slug_exists());
    }
    let mut patch = body.clone();
    if let Some(obj) = patch.as_object_mut() {
        obj.remove("draftId");
    }
    patch["status"] = json!("active");
    if patch.get("isActive").and_then(Value::as_bool).is_none() {
        patch["isActive"] = json!(true);
    }
    Ok(patch)
}

/// POST /api/products — validated, slug conflict 409, effective
/// price persisted via domain rule. With `draftId` (the form's own
/// autosave draft) that same row is patched + promoted instead of
/// inserting a second row conflicting with the draft's slug.
/// Variant/category/tag link writes remain (mod.rs table).
pub async fn create_product(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let errs = validate_create_product(&body);
    if !errs.is_empty() {
        return Err(ApiError(HttpError::validation(errs)));
    }
    let dec = |k: &str| {
        body.get(k)
            .and_then(|v| v.as_f64())
            .and_then(|v| Decimal::try_from(v).ok())
    };
    let effective = effective_price(
        body.get("type").and_then(Value::as_str),
        dec("basePrice"),
        dec("salePrice"),
        &[],
    );
    let draft_id = body
        .get("draftId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let Some(draft_id) = draft_id else {
                return repo::insert_product(conn, tenant_id, &body, effective).await;
            };
            let existing = repo::product_by_id(conn, tenant_id, &draft_id).await?;
            let slug = normalize_slug(
                body["slug"].as_str().unwrap_or_default(),
                body["name"].as_str().unwrap_or_default(),
            );
            let taken_by_other = rw::slug_taken(conn, tenant_id, &slug, Some(&draft_id)).await?;
            let patch = promote_own_draft_body(
                &body,
                existing.as_ref().and_then(|r| r["status"].as_str()),
                taken_by_other,
            )?;
            rw::patch_row(
                conn,
                "\"Product\"",
                tenant_id,
                &draft_id,
                &patch,
                rw::PRODUCT_COLS,
            )
            .await?;
            rw::sync_effective_price(conn, tenant_id, &draft_id)
                .await?
                .ok_or_else(|| ApiError::not_found("Product"))
        })
    })
    .await?;
    Ok(Json(created))
}

/// DELETE /api/products/:id -> {message:'Product deleted'}
pub async fn delete_product(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo::delete_product(conn, tenant_id, &id).await })
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found("Product"));
    }
    Ok(Json(json!({ "message": "Product deleted" })))
}

async fn list_simple(
    state: &CatalogState,
    ctx: &Option<Extension<TenantContext>>,
    table: SimpleTable,
    active_only: Option<bool>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::list_simple(conn, tenant_id, table, active_only).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

async fn get_simple(
    state: &CatalogState,
    ctx: &Option<Extension<TenantContext>>,
    table: SimpleTable,
    id: &str,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(ctx)?;
    // Simple-table ids are text (DDL); unknown id 404s on empty row.
    let id = id.to_string();
    let row = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::get_simple(conn, tenant_id, table, &id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found(table.entity()))?;
    Ok(Json(row))
}

async fn delete_simple(
    state: &CatalogState,
    ctx: &Option<Extension<TenantContext>>,
    table: SimpleTable,
    id: &str,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(ctx)?;
    let id = id.to_string();
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo::delete_simple(conn, tenant_id, table, &id).await })
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found(table.entity()));
    }
    Ok(Json(
        json!({ "message": format!("{} deleted", table.entity()) }),
    ))
}

async fn create_named(
    state: &CatalogState,
    ctx: &Option<Extension<TenantContext>>,
    table: SimpleTable,
    body: &WriteBody,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(ctx)?;
    let name = body.get("name").and_then(Value::as_str).unwrap_or_default();
    if name.trim().is_empty() {
        return Err(ApiError(HttpError::validation(vec![
            "name should not be empty".to_string(),
        ])));
    }
    let slug = body
        .get("slug")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| slugify(name));
    let name = name.to_string();
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo::insert_named(conn, tenant_id, table, &name, &slug).await })
    })
    .await?;
    Ok(Json(created))
}

/// Active-only query shared by brands/categories lists.
#[derive(Debug, Default, serde::Deserialize)]
pub struct ActiveQuery {
    /// 'true' filters active (brands: activeOnly, categories: isActive).
    #[serde(rename = "activeOnly")]
    pub active_only: Option<String>,
    /// Categories spelling.
    #[serde(rename = "isActive")]
    pub is_active: Option<String>,
}

/// GET /api/categories
pub async fn list_categories(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    staff: Option<Extension<StaffContext>>,
    Query(q): Query<ActiveQuery>,
) -> HandlerResult {
    if !is_staff(&staff) {
        // Public: active categories only, and a category whose
        // products are ALL deactivated/draft must not leak onto
        // the storefront (empty categories stay — merchant/demo
        // intent). Staff see everything for management.
        let tenant_id = tenant_uuid_pub(&ctx)?;
        let rows = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
            Box::pin(async move { repo::list_categories_public(conn, tenant_id).await })
        })
        .await?;
        return Ok(Json(Value::Array(rows)));
    }
    let filter = match q.is_active.as_deref() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => None,
    };
    list_simple(&state, &ctx, SimpleTable::Category, filter).await
}

/// GET /api/categories/:id
pub async fn get_category(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    get_simple(&state, &ctx, SimpleTable::Category, &id).await
}

/// POST /api/categories
pub async fn create_category(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    create_named(&state, &ctx, SimpleTable::Category, &body).await
}

/// DELETE /api/categories/:id
pub async fn delete_category(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    delete_simple(&state, &ctx, SimpleTable::Category, &id).await
}

/// GET /api/brands?activeOnly=true
pub async fn list_brands(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ActiveQuery>,
) -> HandlerResult {
    let filter = (q.active_only.as_deref() == Some("true")).then_some(true);
    list_simple(&state, &ctx, SimpleTable::Brand, filter).await
}

/// GET /api/brands/:id — Node message includes id; entity label kept
/// generic here, exact message labelled unknown in report.
pub async fn get_brand(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    get_simple(&state, &ctx, SimpleTable::Brand, &id).await
}

/// POST /api/brands
pub async fn create_brand(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    create_named(&state, &ctx, SimpleTable::Brand, &body).await
}

/// DELETE /api/brands/:id
pub async fn delete_brand(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    delete_simple(&state, &ctx, SimpleTable::Brand, &id).await
}

/// GET /api/tags and /api/tags/public (public shape = same list;
/// facet counts remain).
pub async fn list_tags(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    list_simple(&state, &ctx, SimpleTable::Tag, None).await
}

/// POST /api/tags
pub async fn create_tag(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    create_named(&state, &ctx, SimpleTable::Tag, &body).await
}

/// DELETE /api/tags/:id
pub async fn delete_tag(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    delete_simple(&state, &ctx, SimpleTable::Tag, &id).await
}

/// GET /api/attributes (with nested values)
pub async fn list_attributes(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::list_attributes(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/size-charts
pub async fn list_size_charts(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    list_simple(&state, &ctx, SimpleTable::SizeChart, None).await
}

/// GET /api/size-charts/by-product/:slug
pub async fn size_chart_by_product(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(slug): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let row = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::size_chart_by_product_slug(conn, tenant_id, &slug).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Size chart"))?;
    Ok(Json(row))
}

/// GET /api/combos
pub async fn list_combos(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    list_simple(&state, &ctx, SimpleTable::Combo, None).await
}

/// GET /api/combos/:id
pub async fn get_combo(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    get_simple(&state, &ctx, SimpleTable::Combo, &id).await
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod create_draft_promotion_tests {
    use super::promote_own_draft_body;
    use serde_json::json;

    #[test]
    fn own_draft_promotes_instead_of_slug_conflict() {
        // Autosave draft holds the slug; slug_taken_by_other excludes the
        // draft itself, so Create publishes that same row.
        let body = json!({"name": "Premium Panjabi Eid", "slug": "premium-panjabi-eid",
                          "basePrice": 1500, "draftId": "draft-1"});
        let patch = promote_own_draft_body(&body, Some("draft"), false).unwrap();
        assert_eq!(patch["status"], "active");
        assert_eq!(patch["isActive"], true);
        assert_eq!(patch["slug"], "premium-panjabi-eid");
        assert!(patch.get("draftId").is_none());
    }

    #[test]
    fn other_product_holding_slug_still_conflicts() {
        let body = json!({"name": "Premium Panjabi Eid", "slug": "premium-panjabi-eid",
                          "basePrice": 1500, "draftId": "draft-1"});
        let err = promote_own_draft_body(&body, Some("draft"), true).unwrap_err();
        assert_eq!(err.0.message, "Slug already exists");
    }

    #[test]
    fn non_draft_or_missing_draft_id_never_promotes() {
        let body = json!({"name": "X", "slug": "x", "basePrice": 1, "draftId": "p1"});
        assert!(promote_own_draft_body(&body, Some("active"), false).is_err());
        assert!(promote_own_draft_body(&body, None, false).is_err());
    }

    #[test]
    fn explicit_inactive_toggle_survives_promotion() {
        let body = json!({"name": "X", "slug": "x", "basePrice": 1,
                          "draftId": "draft-1", "isActive": false});
        let patch = promote_own_draft_body(&body, Some("draft"), false).unwrap();
        assert_eq!(patch["status"], "active");
        assert_eq!(patch["isActive"], false);
    }
}
