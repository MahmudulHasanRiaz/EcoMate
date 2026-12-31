//! Catalog HTTP module (Batch 2 lane A + wave 2 write legs).
//! Router = route table.
//!
//! PORTED: products list/slug/check/get/create/delete + PUT, draft
//! create/update/publish, bulk delete/update, variants
//! generate/update/reorder/delete(-all); categories list/get/create/
//! delete + PUT/menu/tree; brands list/get/create/delete + PUT;
//! tags list/public/create/delete + get/PUT/bulk-delete/merge/facets;
//! attributes list + get/create/PUT/delete + values CRUD;
//! size-charts list/by-product + get/create/PUT/delete;
//! combos list/get + create/PUT/delete (+items replace).
//!
//! REMAINING: cursor/keyset list, fields=card, derivative/stock
//! enrichment, category/tag link writes on product create/update,
//! variant writes inside product PUT, media sync legs,
//! GET /api/images/resize, /api/media/* + /api/files (media lane).

mod dto;
mod handlers;
mod handlers_taxonomy;
mod handlers_write;
mod repo;
mod repo_write;

use axum::Router;
use axum::routing::{delete, get, post, put};

/// Bridge for the staff-only inbox product picker
/// (`GET /api/inbox/products`): same repo list the public
/// `/api/products` handler uses, without its public forcing.
pub(crate) use dto::ProductListQuery;
pub use dto::StaffContext;
pub use handlers::CatalogState;
pub(crate) use repo::list_products as list_products_repo;

use handlers as h;
use handlers_taxonomy as t;
use handlers_write as w;

/// Catalog router; mount under tenant middleware + guard layer.
pub fn router(state: CatalogState) -> Router {
    Router::new()
        .route(
            "/api/products",
            get(h::list_products).post(h::create_product),
        )
        .route("/api/products/slug/{slug}", get(h::get_product_by_slug))
        .route("/api/products/check-slug/{slug}", get(h::check_slug))
        .route("/api/products/check-sku/{sku}", get(h::check_sku))
        .route("/api/products/bulk/delete", post(w::bulk_delete_products))
        .route("/api/products/bulk/update", post(w::bulk_update_products))
        .route("/api/products/draft", post(w::create_draft))
        .route("/api/products/draft/{id}", put(w::update_draft))
        .route("/api/products/draft/{id}/publish", post(w::publish_draft))
        .route(
            "/api/products/{id}",
            get(h::get_product)
                .put(w::update_product)
                .delete(h::delete_product),
        )
        .route(
            "/api/products/{id}/variants/generate",
            post(w::generate_variants),
        )
        .route(
            "/api/products/{id}/variants/reorder",
            put(w::reorder_variants),
        )
        .route(
            "/api/products/{id}/variants",
            delete(w::delete_all_variants),
        )
        .route(
            "/api/products/{id}/variants/{variantId}",
            put(w::update_variant).delete(w::delete_variant),
        )
        .route(
            "/api/categories",
            get(h::list_categories).post(h::create_category),
        )
        .route("/api/categories/menu", get(t::category_menu))
        .route("/api/categories/tree", get(t::category_tree))
        .route(
            "/api/categories/{id}",
            get(h::get_category)
                .put(t::update_category)
                .delete(h::delete_category),
        )
        .route("/api/brands", get(h::list_brands).post(h::create_brand))
        .route(
            "/api/brands/{id}",
            get(h::get_brand)
                .put(t::update_brand)
                .delete(h::delete_brand),
        )
        .route("/api/tags", get(h::list_tags).post(h::create_tag))
        .route("/api/tags/public", get(h::list_tags))
        .route("/api/tags/facets", get(t::tag_facets))
        .route("/api/tags/bulk-delete", post(t::bulk_delete_tags))
        .route("/api/tags/merge", post(t::merge_tags))
        .route(
            "/api/tags/{id}",
            get(t::get_tag).put(t::update_tag).delete(h::delete_tag),
        )
        .route(
            "/api/attributes",
            get(h::list_attributes).post(t::create_attribute),
        )
        .route(
            "/api/attributes/{id}",
            get(t::get_attribute)
                .put(t::update_attribute)
                .delete(t::delete_attribute),
        )
        .route("/api/attributes/{id}/values", post(t::add_attribute_value))
        .route(
            "/api/attributes/{id}/values/{valueId}",
            put(t::update_attribute_value).delete(t::delete_attribute_value),
        )
        .route(
            "/api/size-charts",
            get(h::list_size_charts).post(t::create_size_chart),
        )
        .route(
            "/api/size-charts/by-product/{slug}",
            get(h::size_chart_by_product),
        )
        .route(
            "/api/size-charts/{id}",
            get(t::get_size_chart)
                .put(t::update_size_chart)
                .delete(t::delete_size_chart),
        )
        .route("/api/combos", get(h::list_combos).post(t::create_combo))
        .route(
            "/api/combos/{id}",
            get(h::get_combo)
                .put(t::update_combo)
                .delete(t::delete_combo),
        )
        .with_state(state)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use axum::body::Body;
    use axum::extract::Extension;
    use axum::http::{Request, StatusCode};
    use ecomate_db::{DbKind, DbPool, PoolConfig};
    use tower::ServiceExt;

    use super::{CatalogState, router};
    use crate::tenant_middleware::TenantContext;

    /// Regression: `GET /api/products/check-slug/:slug` (Node
    /// ProductsController.checkSlug, registered before `:id`) must
    /// dispatch to check_slug, never to get_product. The parity
    /// corpus once called the query form `/check-slug?slug=...`,
    /// which is a 3-segment path matching `/api/products/{id}` with
    /// id="check-slug" in Node and Rust alike (404 Product) — that
    /// was the apparent shadowing; the route table was correct.
    /// Proof here: with a tenant context and an unreachable pool,
    /// check_slug reaches the DB layer (500). The query form is an
    /// {id} lookup: "Product".id is text (DDL), so get_product no
    /// longer UUID-parses it away — it reaches the DB layer too
    /// (500 here; a live DB misses and 404s, as in Node).
    #[tokio::test]
    async fn check_slug_not_shadowed_by_product_id_route() {
        let pool = DbPool::connect_lazy(PoolConfig {
            kind: DbKind::Tenant,
            url: "postgres://u:p@127.0.0.1:1/ecomate".to_string(),
            max_connections: 1,
            prewarm: 0,
            idle_timeout: Duration::from_millis(1_000),
            acquire_timeout: Duration::from_millis(200),
            statement_timeout: Duration::from_millis(30_000),
            lock_timeout: Duration::from_millis(5_000),
            idle_in_transaction_timeout: Duration::from_millis(60_000),
        })
        .expect("lazy pool");
        let tenant_id = "11111111-1111-4111-8111-111111111111";
        let app = router(CatalogState { db: Arc::new(pool) }).layer(Extension(TenantContext {
            tenant_id: tenant_id.to_string(),
            slug: "shop".to_string(),
            status: "active".to_string(),
            base_domain: None,
            canonical_host: None,
            is_alias: false,
            is_system: false,
            record: Arc::new(ecomate_domain::tenancy::TenantRecord {
                id: tenant_id.to_string(),
                slug: "shop".to_string(),
                status: "active".to_string(),
                ..Default::default()
            }),
            website_id: None,
            website_slug: None,
            website_name: None,
            website_status: None,
            website_role: None,
            website_canonical_host: None,
            template_id: None,
            template_version: None,
            is_default_website: true,
        }));

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/products/check-slug/shoe")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(
            res.status(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "check-slug/:slug must reach check_slug (DB layer), not get_product 404"
        );

        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/products/check-slug?slug=shoe")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(
            res.status(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "query form matches {{id}} in Node too (text id lookup, DB miss = 404 live); \
             corpus must use the param form"
        );
    }
}
