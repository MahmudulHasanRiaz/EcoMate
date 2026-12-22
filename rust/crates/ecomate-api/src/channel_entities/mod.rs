//! Node `channel-entities` routes (wave 10 sweep SQL legs).
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post, put},
};
use handlers as h;
pub use handlers::ChannelEntitiesState;
pub fn routes(state: ChannelEntitiesState) -> Router {
    Router::new()
        .route(
            "/api/sales-channel/entities",
            get(h::entities).post(h::create_entity),
        )
        .route(
            "/api/sales-channel/entities/{p1}",
            delete(h::remove_entity).patch(h::update_entity),
        )
        .route("/api/sales-channel/overview", get(h::overview))
        .route(
            "/api/sales-channel/pos/showrooms",
            get(h::showrooms).post(h::create_showroom),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}",
            delete(h::remove_showroom).patch(h::update_showroom),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}/day-close",
            get(h::day_close_report).post(h::day_close),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}/report",
            get(h::report),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}/staff",
            put(h::assign_staff),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}/staff/{p2}",
            delete(h::remove_staff),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}/terminals",
            post(h::create_terminal),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}/terminals/{p2}",
            delete(h::remove_terminal).patch(h::update_terminal),
        )
        .route(
            "/api/sales-channel/pos/showrooms/{p1}/terminals/{p2}/heartbeat",
            post(h::heartbeat),
        )
        .route(
            "/api/sales-channel/pos/staff-candidates",
            get(h::staff_candidates),
        )
        .route("/api/sales-channel/pos/warehouses", get(h::warehouses))
        .with_state(state)
}
