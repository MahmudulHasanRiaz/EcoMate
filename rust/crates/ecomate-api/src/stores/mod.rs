//! External stores routes (77). Coverage:
//! rust/STORES-COURIER-COVERAGE.md. Guards (Roles superadmin/admin/
//! employee, RequiresFeature admin_stores, import permission)
//! enforced by guard lane; table records Node surface.

mod dto;
mod handlers;
mod handlers_bridge;
mod handlers_bridge_companion;
mod handlers_bridge_config;
mod handlers_import;
mod handlers_import_catalog;
mod handlers_oauth;
mod handlers_ops;
mod handlers_ops_history;
mod handlers_overrides;
mod handlers_provider;
mod handlers_store_lifecycle;
mod handlers_store_ops;
mod handlers_sync;
mod handlers_webhook_intake;
mod repo;

use axum::{
    Router,
    routing::{delete, get, post, put},
};
use handlers as h;
use handlers_bridge as hb;
use handlers_bridge_companion as hbc;
use handlers_bridge_config as hcfg;
use handlers_import as hi;
use handlers_import_catalog as hic;
use handlers_oauth as ho;
use handlers_ops as hop;
use handlers_ops_history as hoh;
use handlers_overrides as hov;
use handlers_provider as hp;
use handlers_store_lifecycle as hsl;
use handlers_store_ops as hso;
use handlers_sync as hs;
use handlers_webhook_intake as hwi;

pub use handlers::{CredentialCipher, StoresState, SyncEnqueuer};

/// Node-identical route table (stores module, 77 routes).
/// SQL legs wired; seam/provider legs conditional 501 named
/// in handlers (wave 23: no unconditional not_yet mounts).
pub fn routes(state: StoresState) -> Router {
    Router::new()
        .route(
            "/api/internal/stores/{storeId}/release-identity",
            post(hso::release_identity),
        )
        .route(
            "/api/products/{id}/store-availability",
            get(hs::product_availability).put(hs::put_product_availability),
        )
        .route(
            "/api/products/{id}/store-availability/bulk",
            post(hso::bulk_availability),
        )
        .route(
            "/api/products/{id}/store-availability/bulk/{jobId}",
            get(hso::bulk_availability_job),
        )
        .route("/api/store-availability-rules", get(hs::availability_rules))
        .route(
            "/api/store-availability-rules/{categoryId}",
            put(hs::put_availability_rule),
        )
        .route("/api/store-bridge/v1/config", get(hcfg::config))
        .route("/api/store-bridge/v1/contact-check", get(hb::contact_check))
        .route(
            "/api/store-bridge/v1/incomplete-orders",
            post(hbc::incomplete_orders),
        )
        .route(
            "/api/store-bridge/v1/restriction-check",
            get(hbc::restriction_check),
        )
        .route(
            "/api/store-bridge/v1/tracking/events",
            post(hb::tracking_events),
        )
        .route("/api/store-install", get(hso::store_install))
        .route("/api/stores", get(h::list).post(h::create))
        .route(
            "/api/stores/{id}",
            delete(h::disconnect).get(h::detail).patch(h::update),
        )
        .route("/api/stores/{id}/credentials", post(h::rotate_credentials))
        .route("/api/stores/{id}/health", get(h::health))
        .route("/api/stores/{id}/import", post(hi::start_import))
        .route("/api/stores/{id}/import-catalog", get(hic::import_catalog))
        .route(
            "/api/stores/{id}/import-skips",
            delete(h::clear_import_skips)
                .get(h::list_import_skips)
                .post(h::create_import_skip),
        )
        .route(
            "/api/stores/{id}/import-skips/{remoteId}",
            delete(h::delete_import_skip),
        )
        .route(
            "/api/stores/{id}/import/runs/{runId}/image-status",
            get(hso::import_image_status),
        )
        .route(
            "/api/stores/{id}/import/runs/{runId}/retry",
            post(hi::retry_import),
        )
        .route("/api/stores/{id}/order-sync-rows", get(hs::order_sync_rows))
        .route("/api/stores/{id}/products", get(hs::store_products))
        .route(
            "/api/stores/{id}/products/{productId}/overrides/keep",
            post(hov::overrides_keep),
        )
        .route(
            "/api/stores/{id}/products/{productId}/overrides/reset",
            post(hov::overrides_reset),
        )
        .route(
            "/api/stores/{id}/products/{productId}/overrides/reset-all",
            post(hov::overrides_reset_all),
        )
        .route(
            "/api/stores/{id}/reconcile-orders",
            post(hso::reconcile_orders),
        )
        .route("/api/stores/{id}/reconnect", post(hsl::reconnect))
        .route("/api/stores/{id}/remote-product", get(hp::remote_product))
        .route("/api/stores/{id}/sku-mappings", post(hso::sku_mappings))
        .route("/api/stores/{id}/sync", post(hp::sync_store))
        .route("/api/stores/{id}/sync-product", post(hp::sync_product))
        .route("/api/stores/{id}/sync-states", get(hs::sync_states))
        .route(
            "/api/stores/{id}/test-connection",
            post(hp::test_connection),
        )
        .route(
            "/api/stores/{id}/webhook-failures",
            get(hs::webhook_failures),
        )
        .route(
            "/api/stores/{id}/webhook-failures/{failureId}/ignore",
            post(hs::ignore_webhook_failure),
        )
        .route(
            "/api/stores/{id}/webhook-failures/{failureId}/replay",
            post(hoh::replay_webhook_failure),
        )
        .route(
            "/api/stores/{id}/webhooks/ensure",
            post(hsl::webhooks_ensure),
        )
        .route(
            "/api/stores/{id}/webhooks/health",
            get(hsl::webhooks_health),
        )
        .route(
            "/api/stores/oauth/shopify/authorize",
            get(ho::shopify_authorize),
        )
        .route(
            "/api/stores/oauth/shopify/callback",
            get(ho::shopify_callback),
        )
        .route(
            "/api/stores/oauth/woocommerce/authorize",
            get(ho::woo_authorize),
        )
        .route(
            "/api/stores/oauth/woocommerce/callback",
            post(ho::woo_callback),
        )
        .route("/api/stores/oauth/woocommerce/return", get(ho::woo_return))
        .route("/api/stores/sync-all", post(hp::sync_all))
        .route("/api/sync/attempts", get(hs::sync_attempts))
        .route("/api/sync/attempts/{id}/ignore", post(hs::ignore_attempt))
        .route(
            "/api/sync/attempts/{id}/retry",
            post(hop::retry_attempt_one),
        )
        .route("/api/sync/attempts/retry", post(hop::retry_attempts_body))
        .route("/api/sync/attempts/retry-all", post(hop::retry_all))
        .route("/api/sync/health", get(hs::sync_health))
        .route("/api/sync/issues", get(hs::sync_issues))
        .route("/api/sync/issues/{id}/ignore", post(hs::ignore_issue))
        .route("/api/sync/issues/{id}/resolve", post(hs::resolve_issue))
        .route("/api/sync/overrides", get(hs::sync_overrides))
        .route("/api/sync/overrides/history", get(hoh::overrides_history))
        .route("/api/sync/overrides/retry", post(hop::retry_overrides))
        .route("/api/sync/product-history", get(hoh::product_history))
        .route("/api/sync/publish", post(hop::publish))
        .route("/api/sync/retention/purge", post(hop::retention_purge))
        .route("/api/sync/retention/status", get(hs::retention_status))
        .route("/api/sync/runs", get(hs::sync_runs))
        .route("/api/sync/runs/{id}", get(hs::sync_run_detail))
        .route("/api/sync/runs/{id}/cancel", post(hs::cancel_run))
        .route("/api/sync/runs/{id}/items", get(hs::sync_run_items))
        .route(
            "/api/sync/runs/{id}/reason-counts",
            get(hs::sync_run_reason_counts),
        )
        .route("/api/sync/stores/{id}/stock-sync", post(hp::stock_sync))
        .route("/api/webhooks/stores/custom/{storeKey}", post(hwi::custom))
        .route(
            "/api/webhooks/stores/shopify/{storeKey}",
            post(hwi::shopify),
        )
        .route(
            "/api/webhooks/stores/woocommerce/{storeKey}",
            post(hwi::woo),
        )
        .with_state(state)
}
