//! Node `delivery-areas` routes (wave13 sweep B, 2/2).
//! Static BD district/thana data ported; district charges from
//! SystemSetting. Node 10-min charges cache not ported.
mod dto;
mod handlers;
mod repo;
use axum::{Router, routing::get};
use handlers as h;
pub use handlers::DeliveryAreasState;
pub fn routes(state: DeliveryAreasState) -> Router {
    Router::new()
        // GET DeliveryAreasController::getDistricts (@Public)
        .route("/api/delivery-areas/districts", get(h::get_districts))
        // GET DeliveryAreasController::getThanas (@Public)
        .route(
            "/api/delivery-areas/districts/{p1}/thanas",
            get(h::get_thanas),
        )
        .with_state(state)
}

/// All 64 district names (onboarding delivery zones pin the
/// outside-Dhaka rate to every district but Dhaka).
pub(crate) fn district_names() -> Vec<&'static str> {
    repo::BD_DISTRICTS.iter().map(|d| d.name).collect()
}
