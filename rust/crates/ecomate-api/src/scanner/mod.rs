//! Node `scanner` routes (wave13 sweep B + execute).
//! purposes static; resolve = generic resolver SQL (+ handed-
//! over/order-status/sticker adjustments; DISPATCH_RETURN and
//! RETURN_RECEIVE linked-candidate resolve legs honest 501);
//! scan execute delegates to dispatch/rtn/orders/returns domain
//! handlers (execute.rs, all five purposes incl. batch/damage).
mod dto;
mod execute;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
use handlers as h;
pub use handlers::ScannerState;
pub fn routes(state: ScannerState) -> Router {
    Router::new()
        // GET ScannerController::listPurposes
        .route("/api/scanner/purposes", get(h::list_purposes))
        // POST ScannerController::resolve
        .route("/api/scanner/resolve", post(h::resolve))
        // POST ScannerController::scan
        .route("/api/scanner/scan", post(h::scan))
        .with_state(state)
}
