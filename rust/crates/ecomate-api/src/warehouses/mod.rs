//! Warehouses/suppliers/purchases/credit routes. Route table in one place; handlers thin, SQL in repo.rs.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{get, post, put},
};
use handlers::not_yet;

/// Node-identical route table for warehouses.
pub fn routes() -> Router {
    Router::new()
        // Warehouses (23), suppliers (8), purchases (10), credit (2)
        .route("/api/warehouses", get(not_yet).post(not_yet))
        .route("/api/warehouses/bin-locations", get(not_yet))
        .route(
            "/api/warehouses/{id}",
            get(not_yet).put(not_yet).delete(not_yet),
        )
        .route(
            "/api/warehouses/{id}/bin-locations",
            get(not_yet).post(not_yet),
        )
        .route(
            "/api/warehouses/{id}/bin-locations/{binId}",
            put(not_yet).delete(not_yet),
        )
        .route("/api/warehouses/{id}/zones", get(not_yet).post(not_yet))
        .route(
            "/api/warehouses/{id}/zones/{zoneId}",
            put(not_yet).delete(not_yet),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks",
            get(not_yet).post(not_yet),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks/{rackId}",
            put(not_yet).delete(not_yet),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks/{rackId}/shelves",
            get(not_yet).post(not_yet),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks/{rackId}/shelves/{shelfId}",
            put(not_yet).delete(not_yet),
        )
        .route("/api/suppliers", get(not_yet).post(not_yet))
        .route(
            "/api/suppliers/{id}",
            get(not_yet).put(not_yet).delete(not_yet),
        )
        .route("/api/suppliers/{id}/payments", get(not_yet).post(not_yet))
        .route("/api/suppliers/payments/{paymentId}", get(not_yet))
        .route("/api/purchases", get(not_yet).post(not_yet))
        .route("/api/purchases/grn/{grnId}", get(not_yet))
        .route(
            "/api/purchases/{id}",
            get(not_yet).put(not_yet).delete(not_yet),
        )
        .route("/api/purchases/{id}/cancel", post(not_yet))
        .route("/api/purchases/{id}/short-close", post(not_yet))
        .route("/api/purchases/{id}/grn", post(not_yet))
        .route("/api/purchases/{id}/grns", get(not_yet))
        .route("/api/customers/{id}/credit", get(not_yet))
        .route("/api/orders/{id}/apply-credit", post(not_yet))
}
