//! Node `referrals` routes (wave 11 sweep SQL legs + wave 28 convert, 10/10).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, patch, post},
};
use handlers as h;
pub use handlers::ReferralsState;
pub fn routes(state: ReferralsState) -> Router {
    Router::new()
        .route("/api/referrals", get(h::list))
        .route("/api/referrals/{p1}", get(h::find_one))
        .route("/api/referrals/{p1}/active", patch(h::set_active))
        .route("/api/referrals/{p1}/leads", get(h::find_leads))
        .route("/api/referrals/claim", post(h::claim))
        .route("/api/referrals/leads/{p1}/convert", post(h::convert_lead))
        .route("/api/referrals/my", get(h::my_referral))
        .route(
            "/api/referrals/settings",
            get(h::get_settings).patch(h::update_settings),
        )
        .route("/api/referrals/validate/{p1}", get(h::validate_code))
        .with_state(state)
}
