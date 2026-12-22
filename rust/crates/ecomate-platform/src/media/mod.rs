//! media module (wave 15 lane B). Node routes: 22 (inventory
//! routes.csv, main 69d487c). Platform library DB legs + tenant-
//! media proxy + public bytes implemented; upload/from-url honest
//! 501 (seams named in handlers). See PLATFORM-COVERAGE.md.

pub(crate) mod dto;
mod handlers;
mod handlers_tenant;
mod repo;

use axum::Router;
use axum::routing::{delete, get, patch, post};

use crate::state::PlatformState;

/// media router (22 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/media", get(handlers::list).post(handlers::upload_np))
        .route(
            "/api/media/{id}",
            delete(handlers::remove).get(handlers::detail),
        )
        .route("/api/media/{id}/move", patch(handlers::move_folder))
        .route("/api/media/{id}/rename", patch(handlers::rename))
        .route("/api/media/{id}/tags", patch(handlers::tags))
        .route("/api/media/{id}/usage", get(handlers::usage))
        .route("/api/media/folders", get(handlers::folders))
        .route("/api/media/from-url", post(handlers::from_url_np))
        .route("/api/media/stats", get(handlers::stats))
        .route(
            "/api/media/storage",
            get(handlers::storage_get).put(handlers::storage_put),
        )
        .route(
            "/api/media/tenants/{tenantId}",
            get(handlers_tenant::tenant_list),
        )
        .route(
            "/api/media/tenants/{tenantId}/{id}",
            delete(handlers_tenant::tenant_remove).get(handlers_tenant::tenant_detail),
        )
        .route(
            "/api/media/tenants/{tenantId}/{id}/content",
            get(handlers_tenant::tenant_content),
        )
        .route(
            "/api/media/tenants/{tenantId}/{id}/move",
            patch(handlers_tenant::tenant_move),
        )
        .route(
            "/api/media/tenants/{tenantId}/{id}/rename",
            patch(handlers_tenant::tenant_rename),
        )
        .route(
            "/api/media/tenants/{tenantId}/folders",
            get(handlers_tenant::tenant_folders),
        )
        .route(
            "/api/public/avatar/{userId}",
            get(handlers_tenant::public_avatar),
        )
        .route(
            "/api/public/media/{id}",
            get(handlers_tenant::public_content),
        )
        .with_state(state)
}
