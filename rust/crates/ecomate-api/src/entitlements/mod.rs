//! Node `entitlements` routes (wave 10 sweep SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers as h;
pub use handlers::EntitlementsState;
pub fn routes(state: EntitlementsState) -> Router {
    Router::new()
        .route("/api/entitlements/me", get(h::me))
        .route("/api/entitlements/public", get(h::public))
        .route("/api/entitlements/refresh", post(h::refresh))
        .route("/api/entitlements/usage", get(h::usage))
        .route("/api/internal/media", get(h::internal_media_list))
        // folders before {p1} is not required in axum (static wins),
        // kept in Node order for readability.
        .route(
            "/api/internal/media/folders",
            get(h::internal_media_folders),
        )
        .route(
            "/api/internal/media/{p1}",
            delete(h::internal_media_remove).get(h::internal_media_detail),
        )
        .route(
            "/api/internal/media/{p1}/content",
            get(h::internal_media_content),
        )
        .route(
            "/api/internal/media/{p1}/move",
            patch(h::internal_media_move),
        )
        .route(
            "/api/internal/media/{p1}/rename",
            patch(h::internal_media_rename),
        )
        .route("/api/internal/swu-ingest", post(h::swu_ingest))
        .route("/api/internal/usage", get(h::internal_usage))
        .with_state(state)
}
