//! Payments + gateways routes (27 mounts, wave 21 lane B1).
//! Node: payments.controller, gateway-config.controller,
//! bkash-pgw.controller, piprapay.controller. Guards enforced by
//! guard lane; credential values never returned (credentialKeys
//! only), money exact Decimal ::text.

mod dto;
mod handlers;
mod handlers_gateways;
mod handlers_piprapay;
mod handlers_provider;
mod repo;
mod repo_gateway_write;
mod repo_gateways;
mod repo_overrides_bank;
mod repo_provider;
mod repo_verify;

use axum::{
    Router,
    routing::{get, post, put},
};
use handlers as h;
pub use handlers::PaymentsState;
use handlers_gateways as g;
pub(crate) use handlers_gateways::gateway_entitled_held;
use handlers_piprapay as pp;
use handlers_provider as p;

/// Node-identical route table (9 payments + 18 gateways = 27).
pub fn routes(state: PaymentsState) -> Router {
    Router::new()
        // Payments (4) + bKash/PipraPay (5). Static segments before
        // {orderId}/{id} so settings/bkash/piprapay never capture.
        .route("/api/payments", get(h::list_payments))
        .route("/api/payments/settings", get(h::payment_settings))
        .route("/api/payments/bkash/create", post(p::bkash_create))
        .route("/api/payments/bkash/callback", get(p::bkash_callback))
        .route("/api/payments/piprapay/create", post(pp::piprapay_create))
        .route("/api/payments/piprapay/return", get(pp::piprapay_return))
        .route("/api/payments/piprapay/webhook", post(pp::piprapay_webhook))
        .route("/api/payments/{orderId}", post(h::create_payment))
        .route("/api/payments/{id}/verify", put(h::verify_payment))
        // Gateways (18)
        .route(
            "/api/gateways",
            get(g::list_gateways).post(g::create_gateway),
        )
        .route("/api/gateways/admin", get(g::list_admin))
        .route("/api/gateways/options", get(g::list_options))
        .route("/api/gateways/options/{type}", put(g::upsert_option))
        .route("/api/gateways/payment-form", get(g::payment_form))
        .route(
            "/api/gateways/bank-accounts",
            get(g::list_bank_accounts).post(g::create_bank_account),
        )
        .route(
            "/api/gateways/bank-accounts/{id}",
            put(g::update_bank_account).delete(g::delete_bank_account),
        )
        .route(
            "/api/gateways/product-overrides/{productId}",
            get(g::get_product_overrides),
        )
        .route(
            "/api/gateways/product-overrides/{productId}/{type}",
            put(g::put_product_override).delete(g::delete_product_override),
        )
        .route(
            "/api/gateways/combo-overrides/{comboId}",
            get(g::get_combo_overrides),
        )
        .route(
            "/api/gateways/combo-overrides/{comboId}/{type}",
            put(g::put_combo_override).delete(g::delete_combo_override),
        )
        .route(
            "/api/gateways/{code}",
            get(g::find_one).put(g::upsert_gateway),
        )
        .with_state(state)
}
