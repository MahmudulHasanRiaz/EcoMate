//! Catalog HTTP module (Batch 2 lane A). Router = route table.
//!
//! PORTED (handler + repo SQL + domain rules):
//!   GET    /api/products                 (Public; staff strip rules)
//!   GET    /api/products/slug/:slug      (Public; active-only public)
//!   GET    /api/products/check-slug/:slug
//!   GET    /api/products/check-sku/:sku
//!   GET    /api/products/:id
//!   POST   /api/products                 (Roles+admin_products+limit+billing)
//!   DELETE /api/products/:id             (Roles+admin_products)
//!   GET/POST/DELETE /api/categories[/:id], GET /api/categories/:id
//!   GET/POST/DELETE /api/brands[/:id],     GET /api/brands/:id
//!   GET/POST/DELETE /api/tags[/:id],       GET /api/tags/public
//!   GET    /api/attributes               (nested values)
//!   GET    /api/size-charts, GET /api/size-charts/by-product/:slug
//!   GET    /api/combos, GET /api/combos/:id
//!
//! REMAINING (next catalog round, owner Batch 2 lane A):
//!   products: PUT /:id, draft create/update/publish, bulk delete/update,
//!     variants generate/update/reorder/delete(-all), cursor/keyset list,
//!     fields=card projection, derivative/stock enrichment, category/tag
//!     link writes on create/update, store-availability (stores module)
//!   categories: PUT, /menu, /tree; brands: PUT; tags: GET/:id, PUT,
//!     bulk-delete, merge, facets; attributes: POST/PUT/DELETE + values
//!     CRUD; size-charts: POST/PUT/DELETE/GET/:id; combos: POST/PUT/DELETE
//!     (+ ComboItem pricing); images: GET /api/images/resize;
//!     media: all /api/media/* + /api/files (media lane, storage-bound)

mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{delete, get};

pub use dto::StaffContext;
pub use handlers::CatalogState;

/// Catalog router; mount under tenant middleware + guard layer.
pub fn router(state: CatalogState) -> Router {
    Router::new()
        .route(
            "/api/products",
            get(handlers::list_products).post(handlers::create_product),
        )
        .route(
            "/api/products/slug/{slug}",
            get(handlers::get_product_by_slug),
        )
        .route("/api/products/check-slug/{slug}", get(handlers::check_slug))
        .route("/api/products/check-sku/{sku}", get(handlers::check_sku))
        .route(
            "/api/products/{id}",
            get(handlers::get_product).delete(handlers::delete_product),
        )
        .route(
            "/api/categories",
            get(handlers::list_categories).post(handlers::create_category),
        )
        .route(
            "/api/categories/{id}",
            get(handlers::get_category).delete(handlers::delete_category),
        )
        .route(
            "/api/brands",
            get(handlers::list_brands).post(handlers::create_brand),
        )
        .route(
            "/api/brands/{id}",
            get(handlers::get_brand).delete(handlers::delete_brand),
        )
        .route(
            "/api/tags",
            get(handlers::list_tags).post(handlers::create_tag),
        )
        .route("/api/tags/public", get(handlers::list_tags))
        .route("/api/tags/{id}", delete(handlers::delete_tag))
        .route("/api/attributes", get(handlers::list_attributes))
        .route("/api/size-charts", get(handlers::list_size_charts))
        .route(
            "/api/size-charts/by-product/{slug}",
            get(handlers::size_chart_by_product),
        )
        .route("/api/combos", get(handlers::list_combos))
        .route("/api/combos/{id}", get(handlers::get_combo))
        .with_state(state)
}
