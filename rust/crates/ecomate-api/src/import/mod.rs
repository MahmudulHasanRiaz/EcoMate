//! Node `import` routes: WooCommerce CSV product/order import
//! (background jobs + status registry, dry-run validation).
mod csv;
mod customer;
mod customers;
mod dto;
mod handlers;
mod media;
mod orders;
mod products;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::ImportState;
pub fn routes(state: ImportState) -> Router {
    Router::new()
        .route("/api/import/orders", post(h::import_orders))
        .route("/api/import/customers", post(h::import_customers))
        .route("/api/import/products", post(h::import_products))
        .route("/api/import/status/{p1}", get(h::get_job_status))
        .with_state(state)
}
