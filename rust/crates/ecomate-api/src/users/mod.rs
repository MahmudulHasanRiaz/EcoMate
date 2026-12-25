//! Node `users` routes (wave10 SQL legs; wave 28 write legs
//! via central-auth saga + invite mail).
mod central;
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post},
};
/// Bulk org-member roles (orders staff/list reuses the same
/// central-auth internal leg as the users role filter).
pub(crate) use central::member_roles;
use handlers as h;
pub use handlers::UsersState;
pub fn routes(state: UsersState) -> Router {
    Router::new()
        .route("/api/users", get(h::list).post(h::create))
        .route(
            "/api/users/{p1}",
            delete(h::remove).get(h::get_one).put(h::update),
        )
        .route("/api/users/{p1}/deactivate", post(h::deactivate))
        .route("/api/users/{p1}/reset-mfa", post(h::reset_mfa))
        .route("/api/users/{p1}/reactivate", post(h::reactivate))
        .route("/api/users/bulk-delete", post(h::bulk_delete))
        .route("/api/users/bulk-update", post(h::bulk_update))
        .route("/api/users/by-email/{p1}", get(h::by_email))
        .route("/api/users/invite", post(h::invite))
        .with_state(state)
}
