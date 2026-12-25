//! Node `campaigns` routes (wave10 SQL legs; send/test claim +
//! dispatch in send.rs).
mod dto;
mod handlers;
mod repo;
mod send;
use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers as h;
pub use handlers::CampaignsState;
pub fn routes(state: CampaignsState) -> Router {
    Router::new()
        .route("/api/campaigns", get(h::list).post(h::create))
        .route(
            "/api/campaigns/{p1}",
            delete(h::remove).get(h::get_one).put(h::update),
        )
        .route("/api/campaigns/{p1}/send", post(send::send))
        .route("/api/campaigns/{p1}/test", post(send::send_test))
        .route(
            "/api/campaigns/templates",
            get(h::list_templates).post(h::create_template),
        )
        .route(
            "/api/campaigns/templates/{p1}",
            delete(h::remove_template).put(h::update_template),
        )
        .with_state(state)
}
