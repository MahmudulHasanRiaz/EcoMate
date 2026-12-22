//! Media routes (26, wave 13 SQL legs; storage seam).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers as h;
pub use handlers::{BoxFut, MediaState, MediaStorage};
pub fn routes(state: MediaState) -> Router {
    Router::new()
        .route("/api/files", get(h::not_yet))
        .route("/api/images/resize", get(h::resize))
        .route("/api/media", get(h::list))
        .route(
            "/api/media/{id}",
            delete(h::remove).get(h::get_one).patch(h::update_meta),
        )
        .route("/api/media/{id}/attach", post(h::attach))
        .route("/api/media/{id}/attachments", get(h::attachments))
        .route("/api/media/{id}/detach", post(h::detach))
        .route("/api/media/{id}/move", patch(h::move_media))
        .route("/api/media/{id}/rename", patch(h::rename))
        .route("/api/media/{id}/reprocess", post(h::not_yet))
        .route("/api/media/backfill", post(h::not_yet))
        .route("/api/media/backfill-avif", post(h::not_yet))
        .route("/api/media/backfill-derivatives", post(h::not_yet))
        .route("/api/media/bulk-delete", post(h::bulk_delete))
        .route(
            "/api/media/folders",
            delete(h::folder_delete)
                .get(h::folders_list)
                .patch(h::folder_rename)
                .post(h::folder_create),
        )
        .route("/api/media/migrate-orphans", post(h::not_yet))
        .route("/api/media/recover-stuck", post(h::not_yet))
        .route("/api/media/reprocess-failed", post(h::not_yet))
        .route("/api/upload/from-url", post(h::upload_from_url))
        .route("/api/upload/image", post(h::not_yet))
        .route("/api/upload/images", post(h::not_yet))
        .with_state(state)
}
