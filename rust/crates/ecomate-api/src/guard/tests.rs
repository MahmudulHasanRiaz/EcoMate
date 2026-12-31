//! Golden tests for the pure guard decisions (Node main `69d487c`
//! guard/loader/feature semantics). HTTP + DB legs are integration
//! proof owed at staging; decision tables are pinned here.

#![allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]

use std::collections::HashSet;

use serde_json::json;

use super::errors::GuardError;
use super::features::{active_features, can_use, validate_dependencies};
use super::metadata::RouteMeta;
use super::permissions::{
    EffectivePermissionsInput, all_permissions, compute_effective_permissions,
    role_default_permissions, sanitize_permissions,
};
use super::resolve::{AuthUser, authorize};
use super::session::{UserRole, map_org_role, session_token_from_cookie};

fn held(features: &[&str]) -> HashSet<String> {
    features.iter().map(|f| f.to_string()).collect()
}

#[test]
fn feature_dependency_chain() {
    // Child without parent denied (flat check bug Node fixed).
    assert!(!can_use(
        &held(&["admin_inventory_valuation"]),
        "admin_inventory_valuation"
    ));
    assert!(can_use(
        &held(&[
            "admin_inventory_valuation",
            "admin_inventory",
            "admin_products"
        ]),
        "admin_inventory_valuation"
    ));
    // Transitive: admin_discount_campaigns -> admin_coupons -> products+orders.
    assert!(!can_use(
        &held(&[
            "admin_discount_campaigns",
            "admin_coupons",
            "admin_products"
        ]),
        "admin_discount_campaigns"
    ));
    // Unknown key: flat, held = usable.
    assert!(can_use(&held(&["made_up_key"]), "made_up_key"));
    assert!(!can_use(&held(&[]), "made_up_key"));
}

#[test]
fn feature_wildcard_except_store_migration() {
    assert!(can_use(&held(&["*"]), "admin_orders"));
    assert!(!can_use(&held(&["*"]), "store_migration"));
    assert!(can_use(&held(&["*", "store_migration"]), "store_migration"));
}

#[test]
fn validate_dependencies_drops_orphans() {
    let out = validate_dependencies(&["admin_brands".to_string(), "admin_orders".to_string()]);
    assert_eq!(out, vec!["admin_orders".to_string()]);
    let star = validate_dependencies(&["*".to_string(), "admin_brands".to_string()]);
    assert_eq!(star.len(), 2);
}

fn strs(features: &[&str]) -> Vec<String> {
    features.iter().map(|f| f.to_string()).collect()
}

#[test]
fn active_features_hides_dependency_orphans() {
    // Node getActiveFeatures: orphan child dropped (transitively),
    // usable + unknown keys kept, order preserved.
    let out = active_features(
        Some(&strs(&[
            "inbox_facebook",
            "admin_orders",
            "admin_discount_campaigns",
            "admin_coupons",
            "made_up_key",
        ])),
        false,
    );
    assert_eq!(out, strs(&["admin_orders", "made_up_key"]));
    // Parent present: child stays.
    let out = active_features(
        Some(&strs(&["inbox_facebook", "admin_unified_inbox"])),
        false,
    );
    assert_eq!(out, strs(&["inbox_facebook", "admin_unified_inbox"]));
    // `*` kept raw (Node canUse('*')); orphans under `*` are usable
    // and stay; store_migration listed only when explicitly held.
    assert_eq!(active_features(Some(&strs(&["*"])), false), strs(&["*"]));
    assert_eq!(
        active_features(Some(&strs(&["*", "admin_brands"])), false),
        strs(&["*", "admin_brands"])
    );
    assert_eq!(
        active_features(Some(&strs(&["*", "store_migration"])), false),
        strs(&["*", "store_migration"])
    );
    // No features: fail closed, except the system inbox grant.
    assert!(active_features(None, false).is_empty());
    let sys = active_features(None, true);
    assert!(sys.contains(&"admin_unified_inbox".to_string()));
    assert!(sys.contains(&"inbox_website_chat".to_string()));
    // System union dedupes and backfills missing channel keys.
    let sys = active_features(Some(&strs(&["storefront", "storefront"])), true);
    assert_eq!(sys.iter().filter(|f| *f == "storefront").count(), 1);
    assert!(sys.contains(&"inbox_facebook".to_string()));
}

#[test]
fn org_role_mapping() {
    assert_eq!(map_org_role("owner"), Some(UserRole::Superadmin));
    assert_eq!(
        map_org_role("packing_assistant"),
        Some(UserRole::PackingAssistant)
    );
    assert_eq!(map_org_role("member"), None);
}

#[test]
fn session_token_cookie_extraction() {
    assert_eq!(
        session_token_from_cookie(Some("a=1; better-auth.session_token=abc.def; b=2")),
        Some("abc.def".to_string())
    );
    assert_eq!(
        session_token_from_cookie(Some("__Secure-better-auth.session_token=xyz%3D")),
        Some("xyz=".to_string())
    );
    // session_data alone never authenticates.
    assert_eq!(
        session_token_from_cookie(Some("better-auth.session_data=zzz")),
        None
    );
    assert_eq!(session_token_from_cookie(None), None);
}

#[test]
fn permission_catalogue_shape() {
    let all = all_permissions();
    assert_eq!(all.len(), 302);
    assert!(all.iter().any(|k| k == "view_orders"));
    assert!(all.iter().any(|k| k == "manage_packing"));
    // sanitize drops unknown + dedupes.
    let clean = sanitize_permissions(&[
        "view_orders".to_string(),
        "nope".to_string(),
        "view_orders".to_string(),
    ]);
    assert_eq!(clean, vec!["view_orders".to_string()]);
}

fn input(role: &str) -> EffectivePermissionsInput {
    EffectivePermissionsInput {
        role: role.to_string(),
        ..Default::default()
    }
}

#[test]
fn effective_permissions_rules() {
    // Superadmin all-open even with a preset.
    let mut i = input("superadmin");
    i.access_preset_id = Some("p1".into());
    i.preset_permissions = Some(json!(["view_orders"]));
    assert_eq!(compute_effective_permissions(&i).len(), 302);
    // Customer: nothing.
    assert!(compute_effective_permissions(&input("customer")).is_empty());
    // Preset supremacy: linked empty preset = no access, no fallback.
    let mut i = input("employee");
    i.employee_listed = true;
    i.access_preset_id = Some("p1".into());
    i.preset_permissions = Some(json!([]));
    assert!(compute_effective_permissions(&i).is_empty());
    // Listed, no preset: nothing (role grants no default).
    let mut i = input("employee");
    i.employee_listed = true;
    assert!(compute_effective_permissions(&i).is_empty());
    // Custom adds count as preset for non-admin; denies subtract.
    let mut i = input("employee");
    i.override_permissions = Some(json!(["view_orders", "edit_orders"]));
    i.denied_permissions = Some(json!(["edit_orders"]));
    assert_eq!(
        compute_effective_permissions(&i),
        vec!["view_orders".to_string()]
    );
    // Admin judgement call: stray override alone does NOT restrict.
    let mut i = input("admin");
    i.override_permissions = Some(json!(["view_orders"]));
    assert_eq!(compute_effective_permissions(&i).len(), 302);
    // Module marks restrict non-listed employee.
    let mut i = input("employee");
    i.module_access = Some(json!(["pos"]));
    assert_eq!(
        compute_effective_permissions(&i),
        vec![
            "manage_pos_sessions".to_string(),
            "view_pos_analytics".to_string()
        ]
    );
    // Malformed stored JSON degrades, never crashes.
    let mut i = input("employee");
    i.override_permissions = Some(json!({"x": 1}));
    assert_eq!(
        compute_effective_permissions(&i),
        role_default_permissions("employee")
    );
    // Role defaults.
    assert_eq!(role_default_permissions("cashier").len(), 2);
    assert_eq!(role_default_permissions("employee").len(), 4);
}

fn user(role: UserRole, permissions: &[&str]) -> AuthUser {
    AuthUser {
        user_id: "u1".into(),
        central_user_id: "c1".into(),
        role,
        customer_profile_id: None,
        permissions: permissions.iter().map(|p| p.to_string()).collect(),
        first_name: "A".into(),
        last_name: "B".into(),
        email: "a@b.c".into(),
        phone: None,
        impersonated: false,
        impersonation_actor: None,
        session: std::sync::Arc::new(
            serde_json::from_value(json!({
                "session": {"id": "s1", "userId": "c1", "expiresAt": "2027-01-01T00:00:00Z"},
                "user": {"id": "c1", "email": "a@b.c", "emailVerified": true, "name": "A B"}
            }))
            .unwrap(),
        ),
    }
}

#[test]
fn authorize_default_deny_and_codes() {
    let meta = RouteMeta::default();
    let err = authorize(&meta, Some(&user(UserRole::Admin, &[])), &held(&[])).unwrap_err();
    assert_eq!(err.code, Some("AUTHORIZATION_MISSING"));
    assert_eq!(err.status, 403);

    let meta = RouteMeta::roles(&["admin"]);
    assert!(authorize(&meta, Some(&user(UserRole::Superadmin, &[])), &held(&[])).is_ok());
    let err = authorize(&meta, Some(&user(UserRole::Employee, &[])), &held(&[])).unwrap_err();
    assert_eq!(err.code, Some("ROLE_DENIED"));

    let meta = RouteMeta::permissions(&["view_orders", "edit_orders"]);
    let err = authorize(
        &meta,
        Some(&user(UserRole::Employee, &["view_orders"])),
        &held(&[]),
    )
    .unwrap_err();
    assert_eq!(err.code, Some("PERMISSION_DENIED"));

    let meta = RouteMeta::permissions_any(&["view_orders", "edit_orders"]);
    assert!(
        authorize(
            &meta,
            Some(&user(UserRole::Employee, &["edit_orders"])),
            &held(&[])
        )
        .is_ok()
    );

    let meta = RouteMeta::own_scoped();
    let err = authorize(&meta, None, &held(&[])).unwrap_err();
    assert_eq!(err.message, "This route requires an authenticated user");

    assert!(authorize(&RouteMeta::public(), None, &held(&[])).is_ok());
}

#[test]
fn authorize_feature_gate() {
    let meta = RouteMeta {
        features: &[("admin_coupons", &[])],
        ..RouteMeta::roles(&["admin"])
    };
    // Feature held but prerequisites missing -> denied on the feature.
    let err = authorize(
        &meta,
        Some(&user(UserRole::Admin, &[])),
        &held(&["admin_coupons"]),
    )
    .unwrap_err();
    assert_eq!(err.code, Some("FEATURE_NOT_INCLUDED"));
    assert_eq!(err.feature.as_deref(), Some("admin_coupons"));
    assert_eq!(
        err.message,
        "Feature \"admin_coupons\" is not included in your plan"
    );
    assert!(
        authorize(
            &meta,
            Some(&user(UserRole::Admin, &[])),
            &held(&["admin_coupons", "admin_products", "admin_orders"])
        )
        .is_ok()
    );
}

#[test]
fn error_body_shapes() {
    let coded = GuardError::org_not_member().body("/api/orders?x=1", "2026-12-22T00:00:00.000Z");
    assert_eq!(coded["statusCode"], 403);
    assert_eq!(coded["code"], "ORG_NOT_MEMBER");
    assert_eq!(coded["path"], "/api/orders");
    assert!(coded.get("error").is_none());

    let plain = GuardError::authentication_required().body("/api/me", "2026-12-22T00:00:00.000Z");
    assert_eq!(plain["statusCode"], 401);
    assert_eq!(plain["error"], "Unauthorized");
    assert_eq!(plain["message"], "Authentication required");

    let upstream = GuardError::auth_upstream_unavailable().body("/api/me", "t");
    assert_eq!(upstream["statusCode"], 503);
    assert_eq!(upstream["code"], "AUTH_UPSTREAM_UNAVAILABLE");
}

#[test]
fn route_meta_table_lookup() {
    use super::metadata::lookup_route_meta;
    // Generated table: every tenant-api route, decorator-merged.
    assert_eq!(super::route_meta_table::ROUTE_META_TABLE.len(), 1220);
    // Guest checkout: public + revenue write, deliberately NO
    // billing area / limit (never-pause; the CSV captured the
    // comment mentioning them, the decorators are absent).
    let orders = lookup_route_meta("POST", "/api/orders").expect("orders create");
    assert!(orders.meta.public && orders.meta.revenue_write);
    assert!(orders.meta.billing_areas.is_empty());
    assert_eq!(orders.meta.requires_limit, None);
    // Product create: roles + feature + billing area + limit.
    let products = lookup_route_meta("POST", "/api/products").expect("products create");
    assert_eq!(products.meta.roles, &["superadmin", "admin", "employee"]);
    assert_eq!(products.meta.billing_areas, &["products"]);
    assert_eq!(products.meta.requires_limit, Some(("products", 1)));
    assert_eq!(products.meta.required_features(), vec!["admin_products"]);
    // Class-level feature + handler permission (accounting).
    let entries = lookup_route_meta("GET", "/api/accounting/entries").expect("entries");
    assert_eq!(entries.meta.permissions, &["view_accounting"]);
    assert_eq!(entries.meta.required_features(), vec!["admin_accounting"]);
    // Static segment beats :param.
    let slug = lookup_route_meta("GET", "/api/products/slug/shoe").expect("slug");
    assert_eq!(slug.path, "/api/products/slug/:slug");
    let by_id = lookup_route_meta("GET", "/api/products/abc-123").expect("by id");
    assert_eq!(by_id.path, "/api/products/:id");
    // check-slug/:slug is its own public route, never :id metadata.
    let check_slug = lookup_route_meta("GET", "/api/products/check-slug/shoe").expect("check-slug");
    assert_eq!(check_slug.path, "/api/products/check-slug/:slug");
    assert!(check_slug.meta.public);
    // SkipTenant + SkipSubscription install landing.
    let install = lookup_route_meta("GET", "/api/store-install").expect("install");
    assert!(install.meta.public && install.meta.skip_tenant && install.meta.skip_subscription);
    // Hand-added Lane C export/import routes mirror their list
    // routes' roles/features (products export is staff-only even
    // though the product list is public).
    let exp = lookup_route_meta("GET", "/api/exports/products").expect("products export");
    assert!(!exp.meta.public);
    assert_eq!(exp.meta.roles, &["superadmin", "admin", "employee"]);
    assert_eq!(exp.meta.required_features(), vec!["admin_products"]);
    let imp = lookup_route_meta("POST", "/api/import/customers").expect("customers import");
    assert_eq!(imp.meta.permissions, &["run_import"]);
    assert_eq!(imp.meta.required_features(), vec!["admin_customers"]);
    // Coupon pause/resume (cycle-16): edit permission + feature.
    for action in ["deactivate", "activate"] {
        let m = lookup_route_meta("POST", &format!("/api/coupons/abc-123/{action}"))
            .expect("coupon toggle meta");
        assert_eq!(m.meta.permissions, &["edit_coupons"]);
        assert_eq!(m.meta.required_features(), vec!["admin_coupons"]);
    }
    // Named media delivery (provider fetch): public like
    // /api/files, or Meta gets 401 JSON and refuses the voice
    // note as an unsupported format (Boss 2026-12-31).
    for method in ["GET", "HEAD"] {
        let named =
            lookup_route_meta(method, "/api/files/abc-voice.m4a").expect("named files meta");
        assert_eq!(named.path, "/api/files/:name");
        assert!(named.meta.public && named.meta.skip_tenant);
    }
    // Hand-added staff-only inbox product picker: meta mirrors
    // /api/inbox/overview exactly (never public like /api/products,
    // or an unresolved session silently gets the public catalogue).
    let picker = lookup_route_meta("GET", "/api/inbox/products").expect("inbox products meta");
    let overview = lookup_route_meta("GET", "/api/inbox/overview").expect("inbox overview meta");
    assert!(!picker.meta.public);
    assert_eq!(picker.meta.roles, overview.meta.roles);
    assert_eq!(picker.meta.roles, &["superadmin", "admin", "employee"]);
    assert_eq!(picker.meta.permissions, overview.meta.permissions);
    assert_eq!(picker.meta.permissions, &["view_inbox"]);
    assert_eq!(
        picker.meta.required_features(),
        overview.meta.required_features()
    );
    // Unknown route: no meta (caller fails closed / 404).
    assert!(lookup_route_meta("GET", "/api/not-a-route").is_none());
    // Every non-public route carries a declaration (Node default-deny
    // would make it unreachable otherwise).
    for entry in super::route_meta_table::ROUTE_META_TABLE {
        assert!(
            entry.meta.public || entry.meta.has_declaration(),
            "{} {} has no declaration",
            entry.method,
            entry.path
        );
    }
}
