//! Node `tenant-domains` routes (wave12 sweep, 6/6 platform
//! proxy legs exactly as Node: tenant backend never owns
//! domain data, DNS recheck happens platform-side).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, patch, post},
};
use handlers as h;
pub use handlers::TenantDomainsState;
pub fn routes(state: TenantDomainsState) -> Router {
    Router::new()
        .route("/api/settings/domains", get(h::list).post(h::add))
        .route("/api/settings/domains/{p1}", delete(h::remove))
        .route("/api/settings/domains/{p1}/main", post(h::set_main))
        .route("/api/settings/domains/{p1}/recheck", post(h::recheck))
        .route(
            "/api/settings/domains/{p1}/redirect",
            patch(h::set_redirect),
        )
        .with_state(state)
}
