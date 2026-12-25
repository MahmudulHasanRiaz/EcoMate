//! Node `tenant-migration` routes. Lifecycle, chunk transfer,
//! delta capture and cutover implemented; export/import/
//! rollback/delta fetch/apply conditional-501 on package-crypto
//! + catalog/COPY legs (see handlers module doc).
mod dto;
mod handlers;
mod repo;
mod storage;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::TenantMigrationState;
pub fn routes(state: TenantMigrationState) -> Router {
    Router::new()
        .route("/api/tenant-migration", get(h::list).post(h::create))
        .route("/api/tenant-migration/{p1}/cutover", post(h::cutover))
        .route(
            "/api/tenant-migration/{p1}/delta/apply",
            post(h::delta_apply),
        )
        .route(
            "/api/tenant-migration/{p1}/delta/fetch",
            post(h::delta_fetch),
        )
        .route(
            "/api/tenant-migration/{p1}/delta/start",
            post(h::delta_start),
        )
        .route("/api/tenant-migration/{p1}/delta/stop", post(h::delta_stop))
        .route("/api/tenant-migration/{p1}/export", post(h::export_package))
        .route("/api/tenant-migration/{p1}/import", post(h::import_package))
        .route(
            "/api/tenant-migration/{p1}/package/chunks/{p2}",
            get(h::package_chunk),
        )
        .route("/api/tenant-migration/{p1}/rollback", post(h::rollback))
        .route("/api/tenant-migration/{p1}/upload", get(h::upload_status))
        .route(
            "/api/tenant-migration/{p1}/upload/chunks",
            post(h::upload_chunk),
        )
        .route("/api/tenant-migration/claim", post(h::claim))
        .route("/api/tenant-migration/links/{p1}/extend", post(h::extend))
        .route("/api/tenant-migration/links/{p1}/revoke", post(h::revoke))
        .with_state(state)
}
