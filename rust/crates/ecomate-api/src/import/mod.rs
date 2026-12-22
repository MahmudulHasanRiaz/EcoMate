//! Node `import` routes (wave13 sweep A: upload validation +
//! job-status registry; CSV processing legs honest 501).
mod dto;
mod handlers;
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
        .route("/api/import/products", post(h::import_products))
        .route("/api/import/status/{p1}", get(h::get_job_status))
        .with_state(state)
}
