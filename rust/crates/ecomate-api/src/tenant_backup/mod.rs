//! Node `tenant-backup` routes. All 8 handlers implemented;
//! create/restore enqueue through the registered BullMQ seam
//! (conditional 501 until the bin registers the producer).
mod dto;
mod handlers;
mod repo;
mod storage;
use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers as h;
pub use handlers::{TenantBackupEnqueuer, TenantBackupState, enqueue_spec, register_enqueue_seam};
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
