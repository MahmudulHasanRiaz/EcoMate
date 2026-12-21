//! Settings-family routes (56): system-settings 17, settings
//! 6, smtp-settings 4, auth-settings 2, block-settings 2,
//! landing-pages 9, cms-pages 8, feed 8.
//! Coverage: rust/SETTINGS-COVERAGE.md. Guards (roles,
//! features admin_settings/smtp_server/admin_blocking,
//! permissions) enforced by guard lane.

mod dto;
mod handlers;
mod repo;

use axum::{
    Router,
    routing::{delete, get, post, put},
};
use handlers::{
    create_landing, not_yet, smtp_test, update_block_settings, update_landing, upsert_auth_provider,
};

/// Node-identical route table (settings family, 56 routes).
pub fn routes() -> Router {
    Router::new()
        // system-settings (17)
        .route("/api/system-settings", get(not_yet))
        .route("/api/system-settings/{key}", post(not_yet))
        .route("/api/system-settings/admin-pwa-icon/{kind}", get(not_yet))
        .route("/api/system-settings/admin-pwa-manifest", get(not_yet))
        .route("/api/system-settings/branding", get(not_yet))
        .route("/api/system-settings/footer-config", get(not_yet))
        .route("/api/system-settings/inbox-pwa-manifest", get(not_yet))
        .route("/api/system-settings/inventory-enabled", get(not_yet))
        .route("/api/system-settings/pos-pwa-icon/{kind}", get(not_yet))
        .route("/api/system-settings/pos-pwa-manifest", get(not_yet))
        .route("/api/system-settings/smtp", get(not_yet).put(not_yet))
        .route("/api/system-settings/smtp/test", post(smtp_test))
        .route("/api/system-settings/storage", get(not_yet))
        .route("/api/system-settings/storefront", get(not_yet))
        .route(
            "/api/system-settings/storefront-pwa-icon/{kind}",
            get(not_yet),
        )
        .route("/api/system-settings/storefront-pwa-manifest", get(not_yet))
        // user settings (6, own-scoped)
        .route("/api/settings", get(not_yet))
        .route("/api/settings/account", put(not_yet))
        .route("/api/settings/appearance", put(not_yet))
        .route("/api/settings/display", put(not_yet))
        .route("/api/settings/notifications", put(not_yet))
        .route("/api/settings/profile", put(not_yet))
        // smtp-settings (4)
        .route("/api/settings/smtp", get(not_yet).put(not_yet))
        .route("/api/settings/smtp/test", post(smtp_test))
        .route("/api/settings/smtp/topup", post(not_yet))
        // auth-settings (2)
        .route("/api/auth-settings", get(not_yet))
        .route("/api/auth-settings/{provider}", put(upsert_auth_provider))
        // block-settings (2)
        .route(
            "/api/block-settings",
            get(not_yet).put(update_block_settings),
        )
        // landing-pages (9)
        .route("/api/landing-pages", get(not_yet).post(create_landing))
        .route(
            "/api/landing-pages/{id}",
            delete(not_yet).get(not_yet).put(update_landing),
        )
        .route("/api/landing-pages/{id}/publish", post(not_yet))
        .route("/api/landing-pages/{id}/unpublish", post(not_yet))
        .route("/api/landing-pages/preview/{slug}", get(not_yet))
        .route("/api/landing-pages/published/{slug}", get(not_yet))
        // cms-pages (8)
        .route("/api/cms-pages", get(not_yet).post(not_yet))
        .route(
            "/api/cms-pages/{id}",
            delete(not_yet).get(not_yet).put(not_yet),
        )
        .route("/api/cms-pages/footer", get(not_yet))
        .route("/api/cms-pages/public", get(not_yet))
        .route("/api/cms-pages/slug/{slug}", get(not_yet))
        // feed (8)
        .route("/api/v1/feeds/catalog/{token}/{platform}", get(not_yet))
        .route("/api/v1/feeds/config", get(not_yet).post(not_yet))
        .route("/api/v1/feeds/config/{id}", post(not_yet))
        .route("/api/v1/feeds/config/{id}/preview", get(not_yet))
        .route("/api/v1/feeds/config/{id}/regenerate-token", post(not_yet))
        .route("/api/v1/feeds/logs", get(not_yet))
        .route("/api/v1/feeds/taxonomy", get(not_yet))
}
