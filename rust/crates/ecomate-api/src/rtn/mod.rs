//! Node `rtn` routes: reads + create/finalize mutation closures
//! implemented (closure.rs); post-commit WS/cache legs are a
//! named gap (resilient/log-only in Node).
mod closure;
mod dto;
mod handlers;
mod repo;
use axum::{
    Router,
    routing::{get, post},
};
pub use dto::RtnActorContext;
use handlers as h;
pub use handlers::RtnState;
pub(crate) use handlers::finalize_dispatch_return_items;
pub fn routes(state: RtnState) -> Router {
    Router::new()
        .route("/api/rtn/{p1}", get(h::find_by_id))
        .route(
            "/api/rtn/dispatch/{p1}/finalize-return",
            post(h::finalize_dispatch_return),
        )
        .route("/api/rtn/from-order/{p1}", post(h::create_from_partial))
        .route("/api/rtn/order/{p1}", get(h::find_for_original))
        .route("/api/rtn/order/{p1}/all", get(h::find_all_for_original))
        .with_state(state)
}
