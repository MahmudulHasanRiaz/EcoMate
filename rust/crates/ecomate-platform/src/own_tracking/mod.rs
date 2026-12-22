//! own_tracking module. Node routes: 4 (inventory routes.csv,
//! main 69d487c). Operator settings GET/PATCH + public browser
//! config + public event relay implemented (Node
//! own-tracking.controller/service shapes; GA4 secret
//! enc:v1-encrypted at rest, never returned).

pub(crate) mod dto;
mod handlers;
mod repo;

use axum::Router;
use axum::routing::{get, post};

use crate::state::PlatformState;

/// own_tracking router (4 routes).
pub fn router(state: PlatformState) -> Router {
    Router::new()
        .route("/api/public/tracking-config", get(handlers::public_config))
        .route("/api/public/tracking-event", post(handlers::public_event))
        .route(
            "/api/settings/own-tracking",
            get(handlers::get_settings).patch(handlers::update_settings),
        )
        .with_state(state)
}
