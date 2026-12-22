//! Warehouses/suppliers/purchases routes (wave 21 SQL legs).
mod dto;
mod handlers;
mod purchases;
mod purchases_grn;
mod repo;
mod suppliers;

use axum::{
    Router,
    routing::{get, post, put},
};
pub use dto::WarehousesState;
use handlers as h;
use purchases as p;
use purchases_grn as g;
use suppliers as s;

/// Node-identical route table for warehouses.
pub fn routes(state: WarehousesState) -> Router {
    Router::new()
        .route("/api/warehouses", get(h::list_wh).post(h::create_wh))
        .route("/api/warehouses/bin-locations", get(h::list_bins_all))
        .route(
            "/api/warehouses/{id}",
            get(h::get_wh).put(h::update_wh).delete(h::delete_wh),
        )
        .route(
            "/api/warehouses/{id}/bin-locations",
            get(h::list_bins).post(h::create_bin),
        )
        .route(
            "/api/warehouses/{id}/bin-locations/{binId}",
            put(h::update_bin).delete(h::delete_bin),
        )
        .route(
            "/api/warehouses/{id}/zones",
            get(h::list_zones).post(h::create_zone),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}",
            put(h::update_zone).delete(h::delete_zone),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks",
            get(h::list_racks).post(h::create_rack),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks/{rackId}",
            put(h::update_rack).delete(h::delete_rack),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks/{rackId}/shelves",
            get(h::list_shelves).post(h::create_shelf),
        )
        .route(
            "/api/warehouses/{id}/zones/{zoneId}/racks/{rackId}/shelves/{shelfId}",
            put(h::update_shelf).delete(h::delete_shelf),
        )
        .route(
            "/api/suppliers",
            get(s::list_suppliers).post(s::create_supplier),
        )
        .route(
            "/api/suppliers/{id}",
            get(s::get_supplier)
                .put(s::update_supplier)
                .delete(s::delete_supplier),
        )
        .route(
            "/api/suppliers/{id}/payments",
            get(s::list_supplier_payments).post(s::create_supplier_payment),
        )
        .route(
            "/api/suppliers/payments/{paymentId}",
            get(s::get_supplier_payment),
        )
        .route(
            "/api/purchases",
            get(p::list_purchases).post(p::create_purchase),
        )
        .route("/api/purchases/grn/{grnId}", get(g::get_grn))
        .route(
            "/api/purchases/{id}",
            get(p::get_purchase)
                .put(p::update_purchase)
                .delete(p::delete_purchase),
        )
        .route("/api/purchases/{id}/cancel", post(p::cancel_purchase))
        .route(
            "/api/purchases/{id}/short-close",
            post(p::short_close_purchase),
        )
        .route("/api/purchases/{id}/grn", post(g::create_grn))
        .route("/api/purchases/{id}/grns", get(g::list_grns))
        .with_state(state)
}
