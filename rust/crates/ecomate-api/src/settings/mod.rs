//! Settings-family routes (56, wave 13 SQL legs).
//! Coverage: rust/SETTINGS-COVERAGE.md. Guards by guard lane.
mod dto;
mod handlers;
mod handlers_feed;
mod handlers_feed_xml;
mod handlers_footer;
mod handlers_footer_load;
mod handlers_pages;
mod handlers_public;
mod handlers_storefront;
mod handlers_storefront_helpers;
mod handlers_websites;
mod mfa;
mod repo;
use axum::{
    Router,
    routing::{delete, get, post, put},
};
use handlers as h;
pub use handlers::{SecretCipher, SettingsState};
use handlers_feed as f;
use handlers_footer_load as ft;
use handlers_pages as p;
use handlers_public as pubh;
use handlers_storefront as sf;
use handlers_websites as ws;

pub fn routes(state: SettingsState) -> Router {
    Router::new()
        .route("/api/system-settings", get(h::get_all))
        .route("/api/system-settings/{key}", post(h::set_key))
        .route(
            "/api/system-settings/admin-pwa-icon/{kind}",
            get(pubh::pwa_icon),
        )
        .route(
            "/api/system-settings/admin-pwa-manifest",
            get(pubh::admin_pwa_manifest),
        )
        .route("/api/system-settings/branding", get(pubh::branding))
        .route("/api/system-settings/footer-config", get(ft::footer_config))
        .route(
            "/api/system-settings/inbox-pwa-manifest",
            get(pubh::inbox_pwa_manifest),
        )
        .route(
            "/api/system-settings/inventory-enabled",
            get(h::inventory_enabled),
        )
        .route(
            "/api/system-settings/pos-pwa-icon/{kind}",
            get(pubh::pwa_icon),
        )
        .route(
            "/api/system-settings/pos-pwa-manifest",
            get(pubh::pos_pwa_manifest),
        )
        .route(
            "/api/system-settings/smtp",
            get(h::get_smtp_legacy).put(h::put_smtp_legacy),
        )
        .route("/api/system-settings/smtp/test", post(h::smtp_test_legacy))
        .route("/api/system-settings/storage", get(pubh::storage))
        .route("/api/system-settings/storefront", get(sf::storefront))
        .route(
            "/api/system-settings/storefront-pwa-icon/{kind}",
            get(pubh::pwa_icon),
        )
        .route(
            "/api/system-settings/storefront-pwa-manifest",
            get(pubh::storefront_pwa_manifest),
        )
        .route(
            "/api/websites",
            get(ws::list_websites).post(ws::create_website),
        )
        .route("/api/websites/entitlement", get(ws::website_entitlement))
        .route("/api/websites/choose-survivors", post(ws::choose_survivors))
        .route("/api/websites/{id}/disable", post(ws::disable_website))
        .route("/api/websites/{id}/enable", post(ws::enable_website))
        .route("/api/websites/{id}/default", post(ws::default_website))
        .route("/api/websites/{id}", delete(ws::delete_website))
        .route("/api/websites/{id}/settings", get(ws::get_website_settings))
        .route(
            "/api/websites/{id}/settings/{key}",
            put(ws::set_website_setting).delete(ws::clear_website_setting),
        )
        // Theme/section builder (dark: THEME_BUILDER_ENABLED).
        .route("/api/websites/{id}/theme", get(ws::get_theme))
        .route("/api/websites/{id}/theme/draft", put(ws::put_theme_draft))
        .route("/api/websites/{id}/theme/publish", post(ws::publish_theme))
        .route(
            "/api/websites/{id}/theme/discard",
            post(ws::discard_theme_draft),
        )
        .route(
            "/api/websites/{id}/theme/rollback",
            post(ws::rollback_theme),
        )
        .route(
            "/api/websites/{id}/theme/preview-token",
            get(ws::theme_preview_token),
        )
        .route("/api/websites/{id}/theme-preview", get(ws::theme_preview))
        // Template gallery (T3/S6, same dark gate): published
        // releases only, preview mandatory, apply = draft only.
        .route("/api/websites/{id}/templates", get(ws::list_templates))
        .route(
            "/api/websites/{id}/theme/template-preview",
            post(ws::template_preview_token),
        )
        .route(
            "/api/websites/{id}/theme/apply-template",
            post(ws::apply_template),
        )
        .route("/api/settings", get(h::get_user_settings))
        .route(
            "/api/settings/mfa-policy",
            get(mfa::get_mfa_policy).put(mfa::put_mfa_policy),
        )
        .route("/api/settings/account", put(h::put_account))
        .route("/api/settings/appearance", put(h::put_appearance))
        .route("/api/settings/display", put(h::put_display))
        .route("/api/settings/notifications", put(h::put_notifications))
        .route("/api/settings/profile", put(h::put_profile))
        .route("/api/settings/smtp", get(h::get_smtp).put(h::put_smtp))
        .route("/api/settings/smtp/test", post(h::smtp_test))
        .route("/api/settings/smtp/topup", post(pubh::smtp_topup))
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
        .route(
            "/api/landing-pages/{id}/rollback",
            post(p::landing_rollback),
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
        .route(
            "/api/v1/feeds/catalog/{token}/{platform}",
            get(f::feed_catalog),
        )
        .route(
            "/api/v1/feeds/config",
            get(p::feed_list).post(p::feed_create),
        )
        .route("/api/v1/feeds/config/{id}", post(p::feed_update))
        .route("/api/v1/feeds/config/{id}/preview", get(f::feed_preview))
        .route(
            "/api/v1/feeds/config/{id}/regenerate-token",
            post(p::feed_regenerate),
        )
        .route("/api/v1/feeds/logs", get(p::feed_logs))
        .route("/api/v1/feeds/taxonomy", get(f::feed_taxonomy))
        .with_state(state)
}
