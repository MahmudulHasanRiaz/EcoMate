//! Settings-family routes (56, wave 13 SQL legs).
//! Coverage: rust/SETTINGS-COVERAGE.md. Guards by guard lane.
mod dto;
mod handlers;
mod handlers_pages;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post, put},
};
use handlers as h;
pub use handlers::{SecretCipher, SettingsState};
use handlers_pages as p;

pub fn routes(state: SettingsState) -> Router {
    Router::new()
        .route("/api/system-settings", get(h::get_all))
        .route("/api/system-settings/{key}", post(h::set_key))
        .route(
            "/api/system-settings/admin-pwa-icon/{kind}",
            get(h::not_yet),
        )
        .route("/api/system-settings/admin-pwa-manifest", get(h::not_yet))
        .route("/api/system-settings/branding", get(h::not_yet))
        .route("/api/system-settings/footer-config", get(h::not_yet))
        .route("/api/system-settings/inbox-pwa-manifest", get(h::not_yet))
        .route(
            "/api/system-settings/inventory-enabled",
            get(h::inventory_enabled),
        )
        .route("/api/system-settings/pos-pwa-icon/{kind}", get(h::not_yet))
        .route("/api/system-settings/pos-pwa-manifest", get(h::not_yet))
        .route(
            "/api/system-settings/smtp",
            get(h::get_smtp_legacy).put(h::put_smtp_legacy),
        )
        .route("/api/system-settings/smtp/test", post(h::smtp_test))
        .route("/api/system-settings/storage", get(h::not_yet))
        .route("/api/system-settings/storefront", get(h::not_yet))
        .route(
            "/api/system-settings/storefront-pwa-icon/{kind}",
            get(h::not_yet),
        )
        .route(
            "/api/system-settings/storefront-pwa-manifest",
            get(h::not_yet),
        )
        .route("/api/settings", get(h::get_user_settings))
        .route("/api/settings/account", put(h::put_account))
        .route("/api/settings/appearance", put(h::put_appearance))
        .route("/api/settings/display", put(h::put_display))
        .route("/api/settings/notifications", put(h::put_notifications))
        .route("/api/settings/profile", put(h::put_profile))
        .route("/api/settings/smtp", get(h::get_smtp).put(h::put_smtp))
        .route("/api/settings/smtp/test", post(h::smtp_test))
        .route("/api/settings/smtp/topup", post(h::not_yet))
        .route("/api/auth-settings", get(h::get_auth_settings))
        .route(
            "/api/auth-settings/{provider}",
            put(h::upsert_auth_provider),
        )
        .route(
            "/api/block-settings",
            get(h::get_block).put(h::update_block),
        )
        .route(
            "/api/landing-pages",
            get(p::landing_list).post(p::landing_create),
        )
        .route(
            "/api/landing-pages/{id}",
            delete(p::landing_delete)
                .get(p::landing_get)
                .put(p::landing_update),
        )
        .route("/api/landing-pages/{id}/publish", post(p::landing_publish))
        .route(
            "/api/landing-pages/{id}/unpublish",
            post(p::landing_unpublish),
        )
        .route("/api/landing-pages/preview/{slug}", get(p::landing_preview))
        .route(
            "/api/landing-pages/published/{slug}",
            get(p::landing_published),
        )
        .route("/api/cms-pages", get(p::cms_list).post(p::cms_create))
        .route(
            "/api/cms-pages/{id}",
            delete(p::cms_delete).get(p::cms_get).put(p::cms_update),
        )
        .route("/api/cms-pages/footer", get(p::cms_footer))
        .route("/api/cms-pages/public", get(p::cms_public))
        .route("/api/cms-pages/slug/{slug}", get(p::cms_by_slug))
        .route("/api/v1/feeds/catalog/{token}/{platform}", get(h::not_yet))
        .route(
            "/api/v1/feeds/config",
            get(p::feed_list).post(p::feed_create),
        )
        .route("/api/v1/feeds/config/{id}", post(p::feed_update))
        .route("/api/v1/feeds/config/{id}/preview", get(h::not_yet))
        .route(
            "/api/v1/feeds/config/{id}/regenerate-token",
            post(p::feed_regenerate),
        )
        .route("/api/v1/feeds/logs", get(p::feed_logs))
        .route("/api/v1/feeds/taxonomy", get(h::not_yet))
        .with_state(state)
}
