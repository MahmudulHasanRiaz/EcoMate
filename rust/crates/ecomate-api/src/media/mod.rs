//! Media routes (26, wave 13 SQL legs; storage seam).
mod dto;
mod handlers;
mod handlers_maint;
mod handlers_migrate;
mod handlers_upload;
mod repo;
mod resize;
use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers as h;
pub use handlers::{BoxFut, MediaState, MediaStorage};
use handlers_maint as m;
use handlers_migrate as mg;
pub use handlers_upload::MediaDerivatives;
pub(crate) use handlers_upload::parse_parts;
pub fn routes(state: MediaState) -> Router {
    Router::new()
        .route("/api/files", get(m::files))
        // Same delivery with a filename in the path: Meta's media
        // fetcher decides format from the URL path extension +
        // Content-Type; /api/files?key=...m4a has no path
        // extension and Instagram refused the voice note as an
        // unsupported format. Name segment is cosmetic only.
        .route("/api/files/{name}", get(m::files))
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
        .route("/api/media/{id}/reprocess", post(m::reprocess))
        .route("/api/media/backfill", post(m::backfill))
        .route("/api/media/backfill-avif", post(m::backfill_avif))
        .route(
            "/api/media/backfill-derivatives",
            post(m::backfill_derivatives),
        )
        .route("/api/media/bulk-delete", post(h::bulk_delete))
        .route(
            "/api/media/folders",
            delete(h::folder_delete)
                .get(h::folders_list)
                .patch(h::folder_rename)
                .post(h::folder_create),
        )
        .route("/api/media/migrate-orphans", post(mg::migrate_orphans))
        .route("/api/media/recover-stuck", post(m::recover_stuck))
        .route("/api/media/reprocess-failed", post(m::reprocess_failed))
        .route("/api/upload/from-url", post(h::upload_from_url))
        .route("/api/upload/image", post(handlers_upload::upload_image))
        .route("/api/upload/images", post(handlers_upload::upload_images))
        .with_state(state)
}
