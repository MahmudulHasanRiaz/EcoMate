//! Node `auth` routes (wave13 sweep A: me/updateProfile/
//! verifyEmail SQL legs; change-password central proxy 501).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::TenantAuthState;
pub fn routes(state: TenantAuthState) -> Router {
    Router::new()
        .route("/api/auth/change-password", post(h::change_password))
        .route("/api/auth/me", get(h::me).put(h::update_profile))
        .route("/api/auth/verify-email", post(h::verify_email))
        .with_state(state)
}
