//! Multiple EcoMate Website — Phase 4 per-website commerce
//! (dark prep, Lane E).
//!
//! Everything here is inert until BOTH gates open:
//! 1. env `WEBSITE_COMMERCE_ENABLED=true` (default off), and
//! 2. a resolved website context exists for the request.
//!
//! With either gate closed every caller passes `None` and the
//! generated SQL / settings map is byte-identical to today, so
//! this can land before the Phase 1 DDL is applied anywhere:
//! no query references `ProductWebsiteOverride`,
//! `WebsiteSetting`, `Coupon.website_id` or `Order.website_id`
//! unless a website context is present.
//!
//! ## Lane A interface (adapter filled, Lane E recovery)
//! Lane A (Phase 2, `phase2.patch` on 3c04aaf) adds to
//! `TenantContext`: `website_id: Option<String>`,
//! `website_slug: Option<String>`,
//! `website_status: Option<String>`,
//! `website_role: Option<String>`,
//! `website_canonical_host: Option<String>`,
//! `template_id: Option<String>`,
//! `template_version: Option<String>`,
//! `is_default_website: bool`. There is NO `website_name`
//! field, so the order name snapshot stays `None` until Lane A
//! (or a follow-up) publishes the website name on the context
//! — the slug is deliberately NOT used as the snapshot (an
//! invoice must not show a slug as the website name).
//! [`resolve_context`] parses the String id to `Uuid` and
//! requires status ACTIVE (case-insensitive, matching Lane A's
//! `WebsiteRecord::is_active`): DISABLED / DELETED /
//! PENDING_PAYMENT / missing status all resolve to `None`
//! (branded 503 stays Phase 2's call; commerce never serves a
//! non-active website's overrides as live). Legacy registry
//! shape (no website identity) also resolves to `None`.
//!
//! ## Price-override semantics (Phase 1 schema)
//! `ProductWebsiteOverride` is product-level (no variant_id):
//! - `price_override` replaces `basePrice` for that website;
//! - `sale_price_override` replaces `salePrice`;
//! - effective price = COALESCE(sale_price_override,
//!   price_override, effectivePrice) — an override always wins
//!   over the tenant-wide effective price (plan Phase 4);
//! - price_override alone clears the displayed salePrice (the
//!   tenant sale price must not undercut/display against a
//!   website price it was never set for);
//! - variant prices are NOT overridden (schema limit): a
//!   variable product's variant rows keep tenant prices, only
//!   the product-level base/sale/effective presentation moves.
//!   Checkout charges variant price for variant lines, product
//!   override for simple lines — see orders/create_repo.rs.

use std::collections::BTreeMap;

use ecomate_domain::settings::{SettingClass, setting_class};
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::tenant_middleware::TenantContext;

/// Env flag. Default off = dark. Enable only after Phase 1 DDL
/// is applied AND Lane A website resolution is live on staging.
pub const FLAG_ENV: &str = "WEBSITE_COMMERCE_ENABLED";

/// True only for the exact value `true` (same convention as
/// `NEW_SALES_CHANNEL_MODEL_ENABLED`).
#[must_use]
pub fn enabled() -> bool {
    flag_value(std::env::var(FLAG_ENV).ok().as_deref())
}

#[must_use]
pub fn flag_value(v: Option<&str>) -> bool {
    v == Some("true")
}

/// Resolved per-website commerce context for one request.
/// Constructed server-side from host resolution only — never
/// from a client DTO (order tagging must not be forgeable).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebsiteResolveContext {
    /// Platform `Website.id` (= tenant-DB `website_id`).
    pub website_id: Uuid,
    /// Website display name at resolve time, snapshotted onto
    /// orders so invoices survive rename/delete.
    pub website_name: Option<String>,
    pub is_default_website: bool,
}

impl WebsiteResolveContext {
    #[must_use]
    pub fn new(website_id: Uuid, website_name: Option<String>) -> Self {
        Self {
            website_id,
            website_name,
            is_default_website: true,
        }
    }

    /// Pure constructor for the Lane A adapter + tests: a
    /// context exists only when the flag is on AND a website
    /// was resolved.
    #[must_use]
    pub fn from_parts(
        flag_on: bool,
        website_id: Option<Uuid>,
        website_name: Option<String>,
        is_default_website: bool,
    ) -> Option<Self> {
        if !flag_on {
            return None;
        }
        website_id.map(|id| {
            let mut c = Self::new(id, website_name);
            // Real record value, never faked: faking `true` made
            // every website "default" with the commerce flag on,
            // so a second website inherited tenant branding and
            // the main website's design could be restyled by the
            // second website's theme work (Boss, 2026-12-30).
            c.is_default_website = is_default_website;
            c
        })
    }
}

/// Adapter from request tenant context (Lane A Phase 2 shape).
/// A context exists only when the flag is on, a website was
/// resolved, its status is ACTIVE, and its id parses as a
/// `Uuid` (platform `Website.id` is a uuid-as-text; a
/// non-uuid id fails closed to dark, never a guessed scope).
/// Phase 7: `website_name` comes from the registry name on
/// TenantContext (never the slug), so order/invoice snapshots
/// survive rename/delete of the website.
#[must_use]
pub fn resolve_context(ctx: Option<&TenantContext>) -> Option<WebsiteResolveContext> {
    let ctx = ctx?;
    let active = ctx
        .website_status
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case("ACTIVE"));
    if !active {
        return None;
    }
    let website_id = ctx
        .website_id
        .as_deref()
        .and_then(|id| Uuid::parse_str(id).ok())?;
    WebsiteResolveContext::from_parts(
        enabled(),
        Some(website_id),
        ctx.website_name.clone(),
        ctx.is_default_website,
    )
}

/// Order source-website identity, independent of the commerce
/// flag (2026-12-29 staging COD 500): tagging an order with the
/// website it came from is Phase 1/7 bookkeeping, not a Phase 4
/// commerce override, so `WEBSITE_COMMERCE_ENABLED=false` must
/// not strip it. With the flag off the insert omitted every
/// website column and hit a legacy NOT NULL `storefront_id` on
/// the staging orders relation (23502, no order created).
/// Same fail-closed shape as [`resolve_context`]: ACTIVE +
/// uuid only, never DTO-derived. `None` here means the caller
/// falls back to the tenant's deterministic default website
/// (see orders/create_write.rs), never to an untagged order.
#[must_use]
pub fn resolve_identity(ctx: Option<&TenantContext>) -> Option<WebsiteResolveContext> {
    let ctx = ctx?;
    identity_from_parts(
        ctx.website_status.as_deref(),
        ctx.website_id.as_deref(),
        ctx.website_name.clone(),
        ctx.is_default_website,
    )
}

/// Pure core of [`resolve_identity`] (flag-free by design).
#[must_use]
pub fn identity_from_parts(
    status: Option<&str>,
    website_id: Option<&str>,
    website_name: Option<String>,
    is_default_website: bool,
) -> Option<WebsiteResolveContext> {
    if !status.is_some_and(|s| s.eq_ignore_ascii_case("ACTIVE")) {
        return None;
    }
    let website_id = website_id.and_then(|id| Uuid::parse_str(id).ok())?;
    let mut c = WebsiteResolveContext::new(website_id, website_name);
    c.is_default_website = is_default_website;
    Some(c)
}

/// Phase 7 list/report filter (`?websiteId=`): dark = ignored
/// entirely (legacy behaviour, no Phase 1/7 column referenced);
/// flag on + present = must be a uuid, else 400 — a malformed
/// filter must never silently widen to "all websites".
pub fn parse_website_filter(raw: Option<&str>, flag_on: bool) -> Result<Option<Uuid>, String> {
    if !flag_on {
        return Ok(None);
    }
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(s) => Uuid::parse_str(s)
            .map(Some)
            .map_err(|_| "Invalid websiteId".to_string()),
    }
}

/// Phase 7 chat isolation: a visitor token carrying a website
/// claim may only reach a conversation tagged with that same
/// website. Legacy tokens (no claim, pre-Phase-7, 30d TTL) and
/// untagged conversations keep working; a claimed token
/// against a different/untagged conversation fails closed.
#[must_use]
pub fn visitor_website_allowed(claim: Option<Uuid>, conversation_website: Option<Uuid>) -> bool {
    match claim {
        None => true,
        Some(c) => conversation_website == Some(c),
    }
}

/// Phase 7 landing visibility on a resolved website host: the
/// page assigned to this website, or an unassigned page
/// (NULL = works without a website, Boss rule), is visible; a
/// page assigned to another website is not. No resolved
/// website (admin/legacy host) sees everything, as today.
#[must_use]
pub fn landing_visible(page_website: Option<Uuid>, host_website: Option<Uuid>) -> bool {
    match (page_website, host_website) {
        (None, _) | (_, None) => true,
        (Some(p), Some(h)) => p == h,
    }
}

/// Coupon website scope: `Coupon.website_id NULL` = all
/// websites (Boss default). A scoped coupon is redeemable only
/// on its own website. No website context (flag off, staff /
/// manual order, admin host) = today's behaviour, allowed —
/// enforcement bites exactly when a storefront website is
/// resolved, which is where the margin leak lives.
#[must_use]
pub fn coupon_allowed(
    coupon_website_id: Option<Uuid>,
    ctx: Option<&WebsiteResolveContext>,
) -> bool {
    match (coupon_website_id, ctx) {
        (None, _) => true,
        (Some(_), None) => true,
        (Some(scope), Some(c)) => scope == c.website_id,
    }
}

/// Secret-pattern keys must never reach the public storefront
/// composition, including via a WebsiteSetting overlay. Mirrors
/// the SQL regex in settings/handlers_storefront.rs:
/// `(secret|password|passwd|_pass$|access_token|api_key|
/// private_key|credential)` case-insensitive, plus any
/// `token` key: the SQL pattern misses e.g.
/// `tracking_meta_capi_token`, and the public composition
/// never needs a token value, so the overlay is stricter.
#[must_use]
pub fn is_secret_setting_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    k.contains("secret")
        || k.contains("password")
        || k.contains("passwd")
        || k.ends_with("_pass")
        || k.contains("access_token")
        || k.contains("api_key")
        || k.contains("private_key")
        || k.contains("credential")
        || k.contains("token")
}

/// `tracking_meta_destinations` is a B key whose JSON array
/// carries per-destination `accessToken`s. The General path
/// strips them in SQL; the overlay strips them here so a
/// website row can never leak a token the General row wouldn't.
#[must_use]
pub fn sanitise_website_setting_value(key: &str, value: &str) -> Option<String> {
    if key != "tracking_meta_destinations" {
        return Some(value.to_string());
    }
    let parsed: Value = serde_json::from_str(value).ok()?;
    let arr = parsed.as_array()?;
    let stripped: Vec<Value> = arr
        .iter()
        .map(|e| {
            let mut e = e.clone();
            if let Some(o) = e.as_object_mut() {
                o.remove("accessToken");
            }
            e
        })
        .collect();
    Some(Value::Array(stripped).to_string())
}

/// Whole-blob overlay of one website's `WebsiteSetting` rows
/// onto the General settings map, narrowed by the Phase 1
/// registry class (menu_config / homepage_sections /
/// navigation_* are B; checkout/delivery/contact/social are C):
/// - B and C rows replace the General value whole-blob
///   (never deep-merged — Boss-approved granularity);
/// - A (General-only) and unknown rows are ignored: they
///   should not exist at website scope, and ignoring them
///   keeps a stray row from forking tenant-wide config;
/// - secret-pattern keys are dropped (public composition);
/// - presence wins even when empty (explicitly cleared),
///   matching `resolve_setting` semantics.
pub fn overlay_website_settings(
    general: &mut BTreeMap<String, String>,
    website_rows: &[(String, String)],
) {
    for (key, value) in website_rows {
        match setting_class(key) {
            Some(SettingClass::WebsiteOnly) | Some(SettingClass::GeneralDefaultWebsiteOverride) => {
            }
            Some(SettingClass::GeneralOnly) | None => continue,
        }
        if is_secret_setting_key(key) {
            continue;
        }
        let Some(value) = sanitise_website_setting_value(key, value) else {
            continue;
        };
        general.insert(key.clone(), value);
    }
}

/// Flag-free theme overlay: only the published theme document
/// moves from WebsiteSetting into the config map, and the
/// tenant-level document is dropped first so a website with no
/// published document renders Classic instead of inheriting
/// another website's template.
pub fn overlay_theme_document(
    general: &mut BTreeMap<String, String>,
    website_rows: &[(String, String)],
) {
    general.remove("theme_document");
    for (key, value) in website_rows {
        if key == "theme_document"
            && let Some(value) = sanitise_website_setting_value(key, value)
        {
            general.insert(key.clone(), value);
        }
    }
}

/// Flag-free identity/branding overlay (2026-12-29: Food Lover
/// live but title/header still tenant "Features Test Store").
/// Branding is class B (website-only): a resolved website must
/// never inherit another website's name/logo/seo/brand colours
/// just because WEBSITE_COMMERCE_ENABLED is off. Tenant-level
/// B values belong to the default website (legacy), so the
/// default keeps them when it has no own row; a non-default
/// website drops them, takes its own rows, and falls back to
/// its registry name for store_name.
pub const IDENTITY_KEYS: &[&str] = &[
    "store_name",
    "store_logo",
    "store_tagline",
    "storefront_favicon",
    "storefront_og_image",
    "seo_title",
    "seo_description",
    "seo_keywords",
    "brand_primary",
    "brand_primary_dark",
    "brand_accent",
    "brand_bg",
    "brand_text",
    "brand_border",
    "brand_success",
    "brand_danger",
    "brand_shadow_soft",
    "brand_shadow_strong",
    "footer_copyright",
    "footer_description",
    "company_name",
    "hero_slides",
    "hero_secondary_banner",
    "hero_secondary_banner_alt",
    "about_us_text",
    "theme_document",
];

pub fn overlay_identity_settings(
    general: &mut BTreeMap<String, String>,
    website_rows: &[(String, String)],
    website_name: Option<&str>,
    is_default_website: bool,
) {
    if !is_default_website {
        for key in IDENTITY_KEYS {
            general.remove(*key);
        }
    } else {
        general.remove("theme_document");
    }
    for (key, value) in website_rows {
        if IDENTITY_KEYS.contains(&key.as_str())
            && !is_secret_setting_key(key)
            && let Some(value) = sanitise_website_setting_value(key, value)
        {
            general.insert(key.clone(), value);
        }
    }
    if !is_default_website
        && !general
            .get("store_name")
            .is_some_and(|v| !v.trim().is_empty())
        && let Some(name) = website_name.filter(|n| !n.trim().is_empty())
    {
        general.insert("store_name".into(), name.to_string());
    }
}

/// Delivery keys are class C (General default + website
/// override). Admin saves overrides flag-free, so the read
/// side must be flag-free too: with WEBSITE_COMMERCE_ENABLED
/// off, saved delivery overrides were ignored and checkout
/// still said delivery not set (2027-01-01). Same precedent
/// as theme/identity overlays above.
pub const DELIVERY_KEYS: &[&str] = &[
    "shipping_mode",
    "delivery_charge",
    "free_delivery_min",
    "district_charges",
];

/// Per-website checkout field keys (district/thana enable +
/// required). Same flag-free precedent as delivery: admin saves
/// the override in Website settings > Contact, Checkout &
/// Delivery regardless of WEBSITE_COMMERCE_ENABLED, so the read
/// side must honour it flag-free or the override is a dead knob.
pub const CHECKOUT_FIELD_KEYS: &[&str] = &[
    "checkout_coupon_default_expanded",
    "checkout_district_enabled",
    "checkout_district_required",
    "checkout_notes_default_expanded",
    "checkout_thana_enabled",
    "checkout_thana_required",
];

pub fn overlay_delivery_settings(
    general: &mut BTreeMap<String, String>,
    website_rows: &[(String, String)],
) {
    for (key, value) in website_rows {
        if (DELIVERY_KEYS.contains(&key.as_str()) || CHECKOUT_FIELD_KEYS.contains(&key.as_str()))
            && let Some(value) = sanitise_website_setting_value(key, value)
        {
            general.insert(key.clone(), value);
        }
    }
}

/// One query for a website's settings rows (plan scalability
/// #7: no per-key loop). Caller runs it inside `with_tenant`
/// so RLS + the explicit tenant predicate both apply.
pub async fn load_website_settings(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    website_id: Uuid,
) -> Result<Vec<(String, String)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT key, value FROM \"WebsiteSetting\" \
         WHERE tenant_id = $1::uuid AND website_id = $2::uuid",
    )
    .bind(tenant_id)
    .bind(website_id)
    .fetch_all(conn)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(id: Uuid) -> WebsiteResolveContext {
        WebsiteResolveContext::new(id, Some("Site".into()))
    }

    #[test]
    fn flag_is_exact_true_only() {
        assert!(flag_value(Some("true")));
        for v in [None, Some(""), Some("1"), Some("TRUE"), Some("false")] {
            assert!(!flag_value(v), "{v:?}");
        }
    }

    #[test]
    fn context_needs_flag_and_website() {
        let id = Uuid::new_v4();
        assert_eq!(
            WebsiteResolveContext::from_parts(false, Some(id), None, true),
            None
        );
        assert_eq!(
            WebsiteResolveContext::from_parts(true, None, None, true),
            None
        );
        assert_eq!(
            WebsiteResolveContext::from_parts(true, Some(id), None, true).map(|c| c.website_id),
            Some(id)
        );
        // Second website stays non-default (Classic main must not
        // be restyled by the second website's theme).
        assert_eq!(
            WebsiteResolveContext::from_parts(true, Some(id), None, false)
                .map(|c| c.is_default_website),
            Some(false)
        );
        // No context at all: always dark.
        assert_eq!(resolve_context(None), None);
    }

    #[test]
    fn identity_ignores_commerce_flag_but_fails_closed() {
        // Tagging identity exists with the commerce flag off
        // (from_parts(false, ..) is None above); only ACTIVE +
        // uuid resolves, everything else falls back to default.
        let id = Uuid::new_v4();
        let got = identity_from_parts(
            Some("ACTIVE"),
            Some(&id.to_string()),
            Some("Site".into()),
            false,
        );
        assert_eq!(got.map(|c| c.website_id), Some(id));
        for (status, wid) in [
            (None, Some(id.to_string())),
            (Some("DISABLED"), Some(id.to_string())),
            (Some("ACTIVE"), None),
            (Some("ACTIVE"), Some("not-a-uuid".into())),
        ] {
            assert_eq!(
                identity_from_parts(status, wid.as_deref(), None, true),
                None,
                "{status:?} {wid:?}"
            );
        }
        assert_eq!(resolve_identity(None), None);
    }

    #[test]
    fn website_filter_dark_ignored_flag_on_validates() {
        let id = Uuid::new_v4();
        // Dark: even a malformed value is ignored (legacy).
        assert_eq!(parse_website_filter(Some("junk"), false), Ok(None));
        assert_eq!(parse_website_filter(Some(&id.to_string()), false), Ok(None));
        // Flag on: absent/empty = all, uuid = scoped, junk = 400.
        assert_eq!(parse_website_filter(None, true), Ok(None));
        assert_eq!(parse_website_filter(Some("  "), true), Ok(None));
        assert_eq!(
            parse_website_filter(Some(&id.to_string()), true),
            Ok(Some(id))
        );
        assert!(parse_website_filter(Some("junk"), true).is_err());
    }

    #[test]
    fn visitor_claim_isolates_websites_legacy_passes() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        assert!(visitor_website_allowed(Some(a), Some(a)));
        assert!(!visitor_website_allowed(Some(a), Some(b)));
        assert!(!visitor_website_allowed(Some(a), None));
        // Legacy token without a claim: unchanged behaviour.
        assert!(visitor_website_allowed(None, Some(a)));
        assert!(visitor_website_allowed(None, None));
    }

    #[test]
    fn identity_overlay_second_website_never_inherits_branding() {
        let mut map: BTreeMap<String, String> = [
            ("store_name".into(), "Features Test Store".into()),
            ("store_logo".into(), "/features.png".into()),
            ("seo_title".into(), "Features".into()),
            ("brand_primary".into(), "#1446CB".into()),
            ("brand_bg".into(), "#FFFFFF".into()),
            ("currency".into(), "BDT".into()),
        ]
        .into_iter()
        .collect();
        overlay_identity_settings(&mut map, &[], Some("Food Lover"), false);
        assert_eq!(map["store_name"], "Food Lover");
        assert!(!map.contains_key("store_logo"));
        assert!(!map.contains_key("seo_title"));
        // Main website colours never leak into the second website:
        // absent brand_* = not explicit, template palette applies.
        assert!(!map.contains_key("brand_primary"));
        assert!(!map.contains_key("brand_bg"));
        assert_eq!(map["currency"], "BDT");
        // Second website's own colour row is kept (explicit).
        overlay_identity_settings(
            &mut map,
            &[("brand_primary".into(), "#FBBB14".into())],
            Some("Food Lover"),
            false,
        );
        assert_eq!(map["brand_primary"], "#FBBB14");
        // Own row wins over registry name.
        overlay_identity_settings(
            &mut map,
            &[("store_name".into(), "ফুড লাভার".into())],
            Some("Food Lover"),
            false,
        );
        assert_eq!(map["store_name"], "ফুড লাভার");
        // Default website keeps legacy tenant-level branding.
        let mut map2: BTreeMap<String, String> = [
            ("store_name".into(), "Features Test Store".into()),
            ("brand_primary".into(), "#1446CB".into()),
        ]
        .into_iter()
        .collect();
        overlay_identity_settings(&mut map2, &[], Some("features-test-store"), true);
        assert_eq!(map2["store_name"], "Features Test Store");
        assert_eq!(map2["brand_primary"], "#1446CB");
    }

    #[test]
    fn landing_null_works_everywhere_assigned_is_scoped() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        assert!(landing_visible(None, Some(a)));
        assert!(landing_visible(None, None));
        assert!(landing_visible(Some(a), Some(a)));
        assert!(!landing_visible(Some(a), Some(b)));
        assert!(landing_visible(Some(a), None));
    }

    #[test]
    fn coupon_scope_null_is_all_scoped_is_own_website_only() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        // NULL = all websites, with or without context.
        assert!(coupon_allowed(None, None));
        assert!(coupon_allowed(None, Some(&ctx(a))));
        assert!(coupon_allowed(None, Some(&ctx(b))));
        // Scoped: own website yes, other website no.
        assert!(coupon_allowed(Some(a), Some(&ctx(a))));
        assert!(!coupon_allowed(Some(a), Some(&ctx(b))));
        // No context (staff/manual/flag-off): today's behaviour.
        assert!(coupon_allowed(Some(a), None));
    }

    #[test]
    fn overlay_whole_blob_b_and_c_only() {
        let mut map: BTreeMap<String, String> = [
            ("menu_config".into(), r#"{"v":"general"}"#.into()),
            ("homepage_sections".into(), "[]".into()),
            ("delivery_charge".into(), "60".into()),
            ("currency".into(), "BDT".into()),
            ("store_name".into(), "General".into()),
        ]
        .into_iter()
        .collect();
        overlay_website_settings(
            &mut map,
            &[
                // B: menu/homepage whole-blob replace (category
                // presentation rides inside menu_config).
                ("menu_config".into(), r#"{"v":"site-b"}"#.into()),
                ("homepage_sections".into(), r#"[{"id":"b"}]"#.into()),
                // C: delivery override.
                ("delivery_charge".into(), "120".into()),
                // A: must be ignored at website scope.
                ("currency".into(), "USD".into()),
                // Unknown: ignored, never forks config.
                ("mystery_key".into(), "x".into()),
                // B present-empty = explicitly cleared, wins.
                ("store_name".into(), "".into()),
            ],
        );
        assert_eq!(map["menu_config"], r#"{"v":"site-b"}"#);
        assert_eq!(map["homepage_sections"], r#"[{"id":"b"}]"#);
        assert_eq!(map["delivery_charge"], "120");
        assert_eq!(map["currency"], "BDT");
        assert!(!map.contains_key("mystery_key"));
        assert_eq!(map["store_name"], "");
    }

    #[test]
    fn theme_overlay_is_per_website_and_never_inherits() {
        let mut map: BTreeMap<String, String> = [
            (
                "theme_document".into(),
                "{\"templateId\":\"classic\"}".into(),
            ),
            ("menu_config".into(), "{\"v\":\"general\"}".into()),
        ]
        .into_iter()
        .collect();
        overlay_theme_document(
            &mut map,
            &[
                ("theme_document".into(), "{\"templateId\":\"food\"}".into()),
                ("menu_config".into(), "{\"v\":\"site-b\"}".into()),
            ],
        );
        assert_eq!(map["theme_document"], "{\"templateId\":\"food\"}");
        // Commerce-gated keys do not move with the theme overlay.
        assert_eq!(map["menu_config"], "{\"v\":\"general\"}");
        // No published document on this website = no document,
        // never the tenant/other website's.
        overlay_theme_document(&mut map, &[]);
        assert!(!map.contains_key("theme_document"));
    }

    #[test]
    fn overlay_drops_secrets_and_strips_destination_tokens() {
        let mut map: BTreeMap<String, String> = BTreeMap::new();
        overlay_website_settings(
            &mut map,
            &[
                ("tracking_meta_capi_token".into(), "sekret".into()),
                ("tracking_ga4_api_secret".into(), "sekret".into()),
                (
                    "tracking_meta_destinations".into(),
                    r#"[{"pixelId":"1","accessToken":"sekret"}]"#.into(),
                ),
                ("tracking_meta_pixel_id".into(), "123".into()),
            ],
        );
        assert!(!map.contains_key("tracking_meta_capi_token"));
        assert!(!map.contains_key("tracking_ga4_api_secret"));
        let dest = &map["tracking_meta_destinations"];
        assert!(dest.contains("pixelId"), "{dest}");
        assert!(!dest.contains("sekret"), "{dest}");
        assert_eq!(map["tracking_meta_pixel_id"], "123");
        // Malformed destinations JSON: dropped, not leaked raw.
        let mut map2: BTreeMap<String, String> = BTreeMap::new();
        overlay_website_settings(
            &mut map2,
            &[("tracking_meta_destinations".into(), "not json".into())],
        );
        assert!(!map2.contains_key("tracking_meta_destinations"));
    }

    #[test]
    fn secret_key_pattern_mirrors_storefront_sql() {
        assert!(is_secret_setting_key("smtp_pass"));
        assert!(is_secret_setting_key("tracking_ga4_api_secret"));
        assert!(is_secret_setting_key("x_access_token"));
        assert!(is_secret_setting_key("API_KEY"));
        // SQL pattern misses capi_token; overlay is stricter.
        assert!(is_secret_setting_key("tracking_meta_capi_token"));
        assert!(!is_secret_setting_key("menu_config"));
    }
    #[test]
    fn delivery_overlay_is_flag_free_and_scoped() {
        let mut map: BTreeMap<String, String> = [("store_name".into(), "General".into())]
            .into_iter()
            .collect();
        overlay_delivery_settings(
            &mut map,
            &[
                ("shipping_mode".into(), "auto_district".into()),
                ("delivery_charge".into(), "60".into()),
                ("district_charges".into(), "{\"Dhaka\":60}".into()),
                ("checkout_district_enabled".into(), "false".into()),
                ("checkout_thana_required".into(), "true".into()),
                ("store_name".into(), "Hijack".into()),
            ],
        );
        assert_eq!(map["delivery_charge"], "60");
        assert_eq!(map["shipping_mode"], "auto_district");
        assert_eq!(map["checkout_district_enabled"], "false");
        assert_eq!(map["checkout_thana_required"], "true");
        assert_eq!(map["store_name"], "General");
    }
}
