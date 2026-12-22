//! Node `tenant-backup` routes (wave 11 sweep SQL legs, 4/8).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers as h;
pub use handlers::TenantBackupState;
pub fn routes(state: TenantBackupState) -> Router {
    Router::new()
        .route("/api/tenant-backup", get(h::list).post(h::create))
        .route("/api/tenant-backup/{p1}", delete(h::remove).get(h::get_one))
        .route(
            "/api/tenant-backup/{p1}/download-ticket",
            post(h::download_ticket),
        )
        .route("/api/tenant-backup/{p1}/lock", post(h::set_locked))
        .route("/api/tenant-backup/{p1}/restore", post(h::restore))
        .route("/api/tenant-backup/download", get(h::download))
        .with_state(state)
}
