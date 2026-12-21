//! Media routes (26): media 22, upload 3, images 1.
//! Coverage: rust/SETTINGS-COVERAGE.md. Guards (admin_media
//! feature, roles, storage_mb limit) by guard/entitlement lane.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers::{folder_write, not_yet, resize, upload_from_url};

/// Node-identical route table (media family, 26 routes).
pub fn routes() -> Router {
    Router::new()
        .route("/api/files", get(not_yet))
        .route("/api/images/resize", get(resize))
        .route("/api/media", get(not_yet))
        .route(
            "/api/media/{id}",
            delete(not_yet).get(not_yet).patch(not_yet),
        )
        .route("/api/media/{id}/attach", post(not_yet))
        .route("/api/media/{id}/attachments", get(not_yet))
        .route("/api/media/{id}/detach", post(not_yet))
        .route("/api/media/{id}/move", patch(not_yet))
        .route("/api/media/{id}/rename", patch(not_yet))
        .route("/api/media/{id}/reprocess", post(not_yet))
        .route("/api/media/backfill", post(not_yet))
        .route("/api/media/backfill-avif", post(not_yet))
        .route("/api/media/backfill-derivatives", post(not_yet))
        .route("/api/media/bulk-delete", post(not_yet))
        .route(
            "/api/media/folders",
            delete(not_yet)
                .get(not_yet)
                .patch(folder_write)
                .post(folder_write),
        )
        .route("/api/media/migrate-orphans", post(not_yet))
        .route("/api/media/recover-stuck", post(not_yet))
        .route("/api/media/reprocess-failed", post(not_yet))
        .route("/api/upload/from-url", post(upload_from_url))
        .route("/api/upload/image", post(not_yet))
        .route("/api/upload/images", post(not_yet))
}
