//! Node `notifications` routes (wave12 sweep, 6 routes: settings
//! CRUD + logs SQL; send setting/log legs SQL, email dispatch 501).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers as h;
pub use handlers::NotificationsState;
pub fn routes(state: NotificationsState) -> Router {
    Router::new()
        .route("/api/notifications/logs", get(h::find_all_logs))
        .route("/api/notifications/send", post(h::send))
        .route(
            "/api/notifications/settings",
            get(h::find_all_settings).post(h::create_setting),
        )
        .route(
            "/api/notifications/settings/{p1}",
            delete(h::remove_setting).put(h::update_setting),
        )
        .with_state(state)
}
