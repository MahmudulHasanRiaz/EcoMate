//! External stores routes (77). Coverage:
//! rust/STORES-COURIER-COVERAGE.md. Guards (Roles superadmin/admin/
//! employee, RequiresFeature admin_stores, import permission)
//! enforced by guard lane; table records Node surface.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{delete, get, post, put},
};
use handlers::{create, not_yet, update};

/// Node-identical route table (stores module, 77 routes).
/// POST /api/stores and PATCH /api/stores/{id} validate DTOs;
/// every other leg is honest 501 until parity lands.
pub fn routes() -> Router {
    Router::new()
        .route(
            "/api/internal/stores/{storeId}/release-identity",
            post(not_yet),
        )
        .route(
            "/api/products/{id}/store-availability",
            get(not_yet).put(not_yet),
        )
        .route("/api/products/{id}/store-availability/bulk", post(not_yet))
        .route(
            "/api/products/{id}/store-availability/bulk/{jobId}",
            get(not_yet),
        )
        .route("/api/store-availability-rules", get(not_yet))
        .route("/api/store-availability-rules/{categoryId}", put(not_yet))
        .route("/api/store-bridge/v1/config", get(not_yet))
        .route("/api/store-bridge/v1/contact-check", get(not_yet))
        .route("/api/store-bridge/v1/incomplete-orders", post(not_yet))
        .route("/api/store-bridge/v1/restriction-check", get(not_yet))
        .route("/api/store-bridge/v1/tracking/events", post(not_yet))
        .route("/api/store-install", get(not_yet))
        .route("/api/stores", get(not_yet).post(create))
        .route(
            "/api/stores/{id}",
            delete(not_yet).get(not_yet).patch(update),
        )
        .route("/api/stores/{id}/credentials", post(not_yet))
        .route("/api/stores/{id}/health", get(not_yet))
        .route("/api/stores/{id}/import", post(not_yet))
        .route("/api/stores/{id}/import-catalog", get(not_yet))
        .route(
            "/api/stores/{id}/import-skips",
            delete(not_yet).get(not_yet).post(not_yet),
        )
        .route("/api/stores/{id}/import-skips/{remoteId}", delete(not_yet))
        .route(
            "/api/stores/{id}/import/runs/{runId}/image-status",
            get(not_yet),
        )
        .route("/api/stores/{id}/import/runs/{runId}/retry", post(not_yet))
        .route("/api/stores/{id}/order-sync-rows", get(not_yet))
        .route("/api/stores/{id}/products", get(not_yet))
        .route(
            "/api/stores/{id}/products/{productId}/overrides/keep",
            post(not_yet),
        )
        .route(
            "/api/stores/{id}/products/{productId}/overrides/reset",
            post(not_yet),
        )
        .route(
            "/api/stores/{id}/products/{productId}/overrides/reset-all",
            post(not_yet),
        )
        .route("/api/stores/{id}/reconcile-orders", post(not_yet))
        .route("/api/stores/{id}/reconnect", post(not_yet))
        .route("/api/stores/{id}/remote-product", get(not_yet))
        .route("/api/stores/{id}/sku-mappings", post(not_yet))
        .route("/api/stores/{id}/sync", post(not_yet))
        .route("/api/stores/{id}/sync-product", post(not_yet))
        .route("/api/stores/{id}/sync-states", get(not_yet))
        .route("/api/stores/{id}/test-connection", post(not_yet))
        .route("/api/stores/{id}/webhook-failures", get(not_yet))
        .route(
            "/api/stores/{id}/webhook-failures/{failureId}/ignore",
            post(not_yet),
        )
        .route(
            "/api/stores/{id}/webhook-failures/{failureId}/replay",
            post(not_yet),
        )
        .route("/api/stores/{id}/webhooks/ensure", post(not_yet))
        .route("/api/stores/{id}/webhooks/health", get(not_yet))
        .route("/api/stores/oauth/shopify/authorize", get(not_yet))
        .route("/api/stores/oauth/shopify/callback", get(not_yet))
        .route("/api/stores/oauth/woocommerce/authorize", get(not_yet))
        .route("/api/stores/oauth/woocommerce/callback", post(not_yet))
        .route("/api/stores/oauth/woocommerce/return", get(not_yet))
        .route("/api/stores/sync-all", post(not_yet))
        .route("/api/sync/attempts", get(not_yet))
        .route("/api/sync/attempts/{id}/ignore", post(not_yet))
        .route("/api/sync/attempts/{id}/retry", post(not_yet))
        .route("/api/sync/attempts/retry", post(not_yet))
        .route("/api/sync/attempts/retry-all", post(not_yet))
        .route("/api/sync/health", get(not_yet))
        .route("/api/sync/issues", get(not_yet))
        .route("/api/sync/issues/{id}/ignore", post(not_yet))
        .route("/api/sync/issues/{id}/resolve", post(not_yet))
        .route("/api/sync/overrides", get(not_yet))
        .route("/api/sync/overrides/history", get(not_yet))
        .route("/api/sync/overrides/retry", post(not_yet))
        .route("/api/sync/product-history", get(not_yet))
        .route("/api/sync/publish", post(not_yet))
        .route("/api/sync/retention/purge", post(not_yet))
        .route("/api/sync/retention/status", get(not_yet))
        .route("/api/sync/runs", get(not_yet))
        .route("/api/sync/runs/{id}", get(not_yet))
        .route("/api/sync/runs/{id}/cancel", post(not_yet))
        .route("/api/sync/runs/{id}/items", get(not_yet))
        .route("/api/sync/runs/{id}/reason-counts", get(not_yet))
        .route("/api/sync/stores/{id}/stock-sync", post(not_yet))
        .route("/api/webhooks/stores/custom/{storeKey}", post(not_yet))
        .route("/api/webhooks/stores/shopify/{storeKey}", post(not_yet))
        .route("/api/webhooks/stores/woocommerce/{storeKey}", post(not_yet))
}
