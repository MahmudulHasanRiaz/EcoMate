//! Node `attendance-devices` routes (wave10 SQL legs + TCP
//! probe test/sync + credential encryption).
mod dto;
mod handlers;
mod probe;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post},
};
use handlers as h;
pub use handlers::AttendanceDevicesState;
pub fn routes(state: AttendanceDevicesState) -> Router {
    Router::new()
        .route(
            "/api/hr/attendance/devices",
            get(h::list_devices).post(h::create_device),
        )
        .route(
            "/api/hr/attendance/devices/{p1}",
            delete(h::delete_device).patch(h::update_device),
        )
        .route(
            "/api/hr/attendance/devices/{p1}/events",
            get(h::list_events).post(h::ingest),
        )
        .route(
            "/api/hr/attendance/devices/{p1}/mappings",
            get(h::list_mappings).post(h::create_mapping),
        )
        .route(
            "/api/hr/attendance/devices/{p1}/mappings/{p2}",
            delete(h::delete_mapping),
        )
        .route("/api/hr/attendance/devices/{p1}/sync", post(h::sync))
        .route("/api/hr/attendance/devices/{p1}/test", post(h::test))
        .route(
            "/api/hr/attendance/settings",
            get(h::get_settings).patch(h::update_settings),
        )
        .with_state(state)
}
