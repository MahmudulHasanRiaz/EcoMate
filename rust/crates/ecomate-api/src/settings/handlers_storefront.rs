//! Wave 24: GET /api/system-settings/storefront composition.
//! Node getStorefrontConfig (~450 lines). Cache + media-meta
//! (_mediaMeta) seams absent: computed per request, _mediaMeta
//! omitted (named gap; cms precedent). Secret setting values
//! are never selected: secret-pattern keys excluded in SQL,
//! tracking_meta_destinations accessToken stripped in SQL via
//! pg_input_is_valid-guarded jsonb projection, legacy access
//! token presence-only (public projection needs pixelId only).
use super::dto::*;
use super::handlers::{SettingsState, held, ro, tenant};
use super::handlers_footer_load::load_footer_state;
use super::handlers_storefront_helpers::*;
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use crate::website_commerce;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_db::with_tenant;
use serde_json::{Map, Value, json};

type ShipRow = (String, String, Option<String>, Value, Option<String>);
pub async fn storefront(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let held = held(&ctx);
    // All non-secret settings + token-stripped destinations.
    let rows: Vec<(String, String)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT key,
                     CASE WHEN key = 'tracking_meta_destinations'
                            AND pg_input_is_valid(value, 'jsonb')
                            AND jsonb_typeof(value::jsonb) = 'array'
                          THEN COALESCE((SELECT jsonb_agg(e - 'accessToken')
                                         FROM jsonb_array_elements(value::jsonb) e), '[]'::jsonb)::text
                          ELSE value END
                   FROM "SystemSetting" WHERE tenant_id = $1::uuid
                     AND key <> 'tracking_groups'
                     AND NOT (key ~* '(secret|password|passwd|_pass$|access_token|api_key|private_key|credential)')"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    let mut map: Map2 = rows.into_iter().collect();
    // Phase 4: per-website whole-blob overlay (menu_config /
    // homepage_sections / navigation_* = B, checkout/delivery/
    // contact/social = C) before any composition reads the map,
    // so menu, homepage, footer and category presentation all
    // resolve for the resolved website in one place. Dark
    // (no context) = map untouched, no extra query.
    // Published theme document is per-website identity, not a
    // Phase 4 commerce override: it must resolve for the host's
    // website even when WEBSITE_COMMERCE_ENABLED is off (second
    // website published Food Lover but live host rendered the
    // tenant Classic document, 2026-12-29). Full settings overlay
    // stays commerce-gated; theme_document alone is flag-free,
    // and a resolved website never inherits another website's
    // (tenant-level) document.
    let commerce_site = website_commerce::resolve_context(ctx.as_ref().map(|Extension(c)| c));
    let identity_site = website_commerce::resolve_identity(ctx.as_ref().map(|Extension(c)| c));
    if let Some(site) = commerce_site.or(identity_site) {
        let website_rows = with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                website_commerce::load_website_settings(conn, t, site.website_id)
                    .await
                    .map_err(repo::db_err)
            })
        })
        .await?;
        if website_commerce::enabled() {
            map.remove("theme_document");
            website_commerce::overlay_website_settings(&mut map, &website_rows);
            website_commerce::overlay_identity_settings(
                &mut map,
                &website_rows,
                site.website_name.as_deref(),
                site.is_default_website,
            );
        } else {
            // Delivery overrides are saved flag-free in admin;
            // read them flag-free or checkout says not set.
            // Admin may key the override by the deterministic
            // default website while the host resolves a registry
            // row: fall back to those rows when this website has
            // no delivery override of its own.
            let has_delivery = website_rows.iter().any(|(k, _)| {
                website_commerce::DELIVERY_KEYS.contains(&k.as_str())
                    || website_commerce::CHECKOUT_FIELD_KEYS.contains(&k.as_str())
            });
            if !has_delivery {
                let default_rows = with_tenant(&s.db, t, ro(), |conn| {
                    Box::pin(async move {
                        let default_id: uuid::Uuid =
                            sqlx::query_scalar("SELECT md5($1::text || ':default-website')::uuid")
                                .bind(t)
                                .fetch_one(&mut *conn)
                                .await
                                .map_err(repo::db_err)?;
                        website_commerce::load_website_settings(conn, t, default_id)
                            .await
                            .map_err(repo::db_err)
                    })
                })
                .await
                .unwrap_or_default();
                website_commerce::overlay_delivery_settings(&mut map, &default_rows);
            }
            website_commerce::overlay_delivery_settings(&mut map, &website_rows);
            website_commerce::overlay_identity_settings(
                &mut map,
                &website_rows,
                site.website_name.as_deref(),
                site.is_default_website,
            );
        }
    } else {
        // Unresolved website: a tenant-level theme_document is
        // class B (website-only) legacy data — rendering it here
        // restyles whichever host failed to resolve (main
        // Features showed Food anatomy, Boss 2026-12-30).
        // Classic fallback; identity/branding legacy rows stay.
        map.remove("theme_document");
    }
    // Shipping/payment sub-reads: Node logs + defaults on failure.
    let shipping_options: Value = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String, String, String, i32)> = sqlx::query_as(
                r#"SELECT id, name, amount::text, "sortOrder" FROM "ShippingOption"
                   WHERE tenant_id = $1::uuid AND "isActive" = true
                   ORDER BY "sortOrder" ASC, id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!(
                r.into_iter()
                    .map(|(id, name, amount, sort)| json!({"id": id, "name": name,
                    "amount": num(amount.parse().unwrap_or(f64::NAN)), "sortOrder": sort}))
                    .collect::<Vec<_>>()
            ))
        })
    })
    .await
    .unwrap_or_else(|_| json!([]));
    let shipping_zones: Value = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<ShipRow> = sqlx::query_as(
                r#"SELECT id, type, amount::text, districts, label FROM "ShippingZoneGroup"
                       WHERE tenant_id = $1::uuid AND "isActive" = true ORDER BY id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!(
                r.into_iter()
                    .map(
                        |(id, ty, amount, districts, label)| json!({"id": id, "type": ty,
                    "amount": amount.as_deref().filter(|a| !a.is_empty())
                        .map(|a| num(a.parse().unwrap_or(f64::NAN))).unwrap_or(Value::Null),
                    "districts": districts, "label": label})
                    )
                    .collect::<Vec<_>>()
            ))
        })
    })
    .await
    .unwrap_or_else(|_| json!([]));
    let mut payment_options = Map::new();
    for k in ["FULL_PAYMENT", "PARTIAL_PAYMENT", "CASH_ON_DELIVERY"] {
        payment_options.insert(k.into(), json!(true));
    }
    if let Ok(opts) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String, bool)> = sqlx::query_as(
                r#"SELECT type::text, enabled FROM "PaymentOption"
                   WHERE tenant_id = $1::uuid ORDER BY id ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await
    {
        for (ty, enabled) in opts {
            payment_options.insert(ty, json!(enabled));
        }
    }
    // COD checkout option needs the gateway_cod micro, not just
    // the PaymentOption row (guest order create denies otherwise).
    if !can_use(&held, "gateway_cod") {
        payment_options.insert("CASH_ON_DELIVERY".into(), json!(false));
    }
    let main_host = ctx
        .as_ref()
        .and_then(|Extension(c)| c.record.main_host.clone());
    let canonical = resolve_canonical(&map, main_host.as_deref());
    let (_footer_config, footer_groups, _broken) =
        load_footer_state(&s, t, map.get("menu_config").map(String::as_str)).await;
    let footer_configured = _footer_config["configured"].clone();
    let hero_slides = parse_json(map.get("hero_slides").map(String::as_str), json!([]));
    let systems = parse_json(
        Some(map.get("store_systems").map_or("[]", String::as_str)),
        json!([]),
    );
    let mut homepage = parse_json(map.get("homepage_sections").map(String::as_str), json!([]));
    if !homepage.is_array()
        || (homepage.as_array().is_some_and(|a| a.is_empty())
            && !map.contains_key("homepage_sections"))
    {
        homepage = json!([
            {"id": "1", "title": "Featured Gadgets", "type": "featured", "limit": 4, "enabled": true},
            {"id": "2", "title": "New Arrivals", "type": "new_arrivals", "limit": 4, "enabled": true},
            {"id": "3", "title": "Popular Items", "type": "popular", "limit": 4, "enabled": true},
        ]);
    }
    let menu_cfg = parse_json(map.get("menu_config").map(String::as_str), json!({}));
    let menu_part = |k: &str| {
        if menu_cfg.get(k).is_some_and(|v| !v.is_null()) {
            menu_cfg[k].clone()
        } else {
            json!({"mode": "include", "showAllCategories": false,
                   "excludedCategories": [], "items": []})
        }
    };
    let meta_entitled = can_use(&held, "integration_meta");
    let tiktok_entitled = can_use(&held, "integration_tiktok");
    let pixel_id = if meta_entitled {
        let p = get(&map, "tracking_meta_pixel_id");
        if p.is_empty() {
            std::env::var("META_PIXEL_ID").unwrap_or_default()
        } else {
            p.into()
        }
    } else {
        String::new()
    };
    let tiktok_code = if tiktok_entitled {
        let p = get(&map, "tracking_tiktok_pixel_code");
        if p.is_empty() {
            std::env::var("TIKTOK_PIXEL_CODE").unwrap_or_default()
        } else {
            p.into()
        }
    } else {
        String::new()
    };
    let delivery_info = {
        let fallback = json!([
            {"label": "Inside Dhaka", "value": "1–2 business days"},
            {"label": "Outside Dhaka", "value": "3–5 business days"},
            {"label": "Payment", "value": "Cash on Delivery"},
        ]);
        let parsed = match map.get("delivery_info_rows") {
            None => fallback.clone(),
            Some(raw) => parse_json(Some(raw), fallback),
        };
        let rows: Vec<Value> = parsed
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|r| {
                        let (l, v) = (r["label"].as_str()?, r["value"].as_str()?);
                        if l.trim().is_empty() || v.trim().is_empty() {
                            None
                        } else {
                            Some(json!({"label": l.trim(), "value": v.trim()}))
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        json!({
            "enabled": map.get("delivery_info_enabled").is_none_or(|v| v == "true"),
            "title": get(&map, "delivery_info_title"),
            "rows": rows,
        })
    };
    let storefront_url = {
        let u = get(&map, "storefront_url");
        if !u.is_empty() {
            u.to_string()
        } else if let Ok(u) = std::env::var("STOREFRONT_URL")
            .ok()
            .filter(|x| !x.is_empty())
            .ok_or(())
        {
            u
        } else if let Ok(d) = std::env::var("CLIENT_DOMAIN")
            .ok()
            .filter(|x| !x.is_empty())
            .ok_or(())
        {
            format!("https://{d}")
        } else {
            "http://localhost:3000".into()
        }
    };
    let or = |k: &str, d: &str| {
        let v = get(&map, k);
        if v.is_empty() {
            d.to_string()
        } else {
            v.to_string()
        }
    };
    // Colour isolation (main vs second website): `colors` below
    // defaults every unset brand_* to Classic blue, so the
    // storefront cannot tell an explicit blue from a default.
    // colorsExplicit says which keys this website actually set
    // (after the per-website identity overlay); only those may
    // override the template palette.
    let explicit = |k: &str| !get(&map, k).trim().is_empty();
    // Centralized tracking groups assigned to this EcoMate
    // Website (override else defaults): browser ids only, secrets
    // masked in the loader. Empty = legacy flat-key projection.
    let tracking_state = crate::tracking::TrackingState { db: s.db.clone() };
    let website_target = ctx
        .as_ref()
        .and_then(|Extension(c)| c.website_id.clone())
        .unwrap_or_else(|| "default".into());
    let groups_masked =
        crate::tracking::handlers_shared::load_groups_masked(&tracking_state, t).await;
    let assignments = crate::tracking::handlers_shared::load_assignments(
        &tracking_state,
        t,
        "website",
        &website_target,
    )
    .await;
    let browser_groups = |platform: &str| -> Vec<Value> {
        if !can_use(
            &held,
            ecomate_domain::tracking::groups::feature_key(platform),
        ) || !(map
            .get(&format!("tracking_{platform}_enabled"))
            .map(String::as_str)
            == Some("true")
            || (platform == "ga4"
                && !map.contains_key("tracking_ga4_enabled")
                && std::env::var("GA_MEASUREMENT_ID").is_ok_and(|v| !v.trim().is_empty())))
        {
            return Vec::new();
        }
        crate::tracking::handlers_shared::resolved_for(&groups_masked, &assignments, platform)
            .iter()
            .filter(|g| g["browserEnabled"].as_bool() != Some(false))
            .map(|g| crate::tracking::handlers_shared::group_ref(platform, g))
            .filter(|g| !g["browserId"].as_str().unwrap_or("").is_empty())
            .collect()
    };
    let meta_groups = browser_groups("meta");
    let tiktok_groups = browser_groups("tiktok");
    let ga4_groups = browser_groups("ga4");
    let clarity_groups = browser_groups("clarity");
    let group_ids = |rows: &[Value]| -> Vec<String> {
        rows.iter()
            .filter_map(|g| g["browserId"].as_str().map(str::to_string))
            .collect()
    };
    let mut result = Map::new();
    result.insert("storefrontUrl".into(), json!(storefront_url));
    if !canonical.is_empty() {
        result.insert("canonicalDomain".into(), json!(canonical));
    }
    if let Some(v) = map.get("search_engine_indexing") {
        result.insert("searchIndexingEnabled".into(), json!(v == "true"));
    }
    result.insert("homepageSections".into(), homepage);
    // Builder S2: published theme document for this website
    // (whole-blob overlay above already resolved it per-website).
    // Only a schema-valid document is exposed; absent/invalid =
    // key omitted and the storefront renders the Classic path
    // unchanged (dark/gated, zero visual change).
    if let Some(doc) = map
        .get("theme_document")
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(|d| ecomate_domain::settings::validate_theme_document(d).is_ok())
    {
        result.insert("themeDocument".into(), doc);
    }
    result.insert(
        "store".into(),
        json!({
        "name": or("store_name", "EcoMate"), "tagline": get(&map, "store_tagline"),
        "email": get(&map, "store_email"), "phone": get(&map, "store_phone"),
        "address": get(&map, "store_address")}),
    );
    result.insert("systems".into(), systems);
    result.insert(
        "currency".into(),
        json!({
        "code": or("currency", "BDT"), "symbol": or("currency_symbol", "৳")}),
    );
    // Delivery rate presence (Boss 2026-12-30): an explicit 0 is
    // free delivery, an absent/invalid charge is null — never
    // folded to 0, or no surface can tell free from unset.
    // `deliveryConfigured` is the canonical mode-aware answer
    // (options need an active option; auto_district needs a
    // charge row, a custom zone, or a district map), computed on
    // the website-overlaid map so display matches order charge.
    let delivery_charge =
        ecomate_domain::settings::delivery_amount(map.get("delivery_charge").map(String::as_str));
    let active_options = shipping_options.as_array().map_or(0, |a| a.len() as i64);
    let active_custom_zones = shipping_zones.as_array().map_or(0, |a| {
        a.iter()
            .filter(|z| {
                z.get("type").and_then(Value::as_str) == Some("custom_amount")
                    && z.get("amount").is_some_and(|v| !v.is_null())
            })
            .count() as i64
    });
    let delivery_configured = ecomate_domain::settings::delivery_configured(
        map.get("shipping_mode").map(String::as_str),
        map.get("delivery_charge").map(String::as_str),
        map.get("district_charges").map(String::as_str),
        active_options,
        active_custom_zones,
    );
    result.insert("deliveryConfigured".into(), json!(delivery_configured));
    result.insert("delivery".into(), json!({
        "charge": delivery_charge.map_or(Value::Null, |d| num(d.to_string().parse().unwrap_or(f64::NAN))),
        "freeDeliveryMin": num(parse_float(map.get("free_delivery_min").map_or("0", String::as_str)))}));
    result.insert(
        "hero".into(),
        json!({"slides": hero_slides,
        "secondaryBanner": get(&map, "hero_secondary_banner"),
        "secondaryBannerAlt": get(&map, "hero_secondary_banner_alt")}),
    );
    result.insert(
        "social".into(),
        json!({
        "facebook": get(&map, "social_facebook"), "instagram": get(&map, "social_instagram"),
        "youtube": get(&map, "social_youtube"), "whatsapp": get(&map, "social_whatsapp"),
        "messengerUsername": get(&map, "social_messenger_username")}),
    );
    result.insert(
        "order".into(),
        json!({
        "whatsapp": get(&map, "order_whatsapp"), "callNumber": get(&map, "order_call_number"),
        "blockedPhoneMessage": or("blocked_phone_message",
            "This phone number has been blocked. Please contact support.")}),
    );
    result.insert(
        "branding".into(),
        json!({
        "storefrontFavicon": get(&map, "storefront_favicon"),
        "storefrontOgImage": get(&map, "storefront_og_image"),
        "storeLogo": get(&map, "store_logo"), "adminTitle": get(&map, "admin_title"),
        "adminFavicon": get(&map, "admin_favicon"), "adminTagline": get(&map, "admin_tagline"),
        "colors": {
            "primary": or("brand_primary", "#1446CB"),
            "primaryDark": or("brand_primary_dark", "#0F3497"),
            "accent": or("brand_accent", "#E77250"), "text": or("brand_text", "#0a0a0a"),
            "background": or("brand_bg", "#FFFFFF"), "success": or("brand_success", "#22C55E"),
            "danger": or("brand_danger", "#EF4444"), "border": or("brand_border", "#E5E7EB"),
            "shadowSoft": or("brand_shadow_soft", "0 8px 25px rgba(20,70,203,0.15)"),
            "shadowStrong": or("brand_shadow_strong", "0 15px 45px -5px rgba(20,70,203,0.6)"),
        },
        "colorsExplicit": {
            "primary": explicit("brand_primary"),
            "primaryDark": explicit("brand_primary_dark"),
            "accent": explicit("brand_accent"), "text": explicit("brand_text"),
            "background": explicit("brand_bg"), "success": explicit("brand_success"),
            "danger": explicit("brand_danger"), "border": explicit("brand_border"),
            "shadowSoft": explicit("brand_shadow_soft"),
            "shadowStrong": explicit("brand_shadow_strong"),
        }}),
    );
    result.insert(
        "seo".into(),
        json!({"title": get(&map, "seo_title"),
        "description": get(&map, "seo_description"), "keywords": get(&map, "seo_keywords")}),
    );
    result.insert(
        "footer".into(),
        json!({"description": get(&map, "footer_description"),
        "copyright": get(&map, "footer_copyright")}),
    );
    result.insert("about".into(), json!({"text": get(&map, "about_us_text")}));
    result.insert(
        "shipping".into(),
        json!({"info": get(&map, "shipping_info")}),
    );
    result.insert("payment".into(), json!({"info": get(&map, "payment_info")}));
    result.insert(
        "meta".into(),
        json!({
        "pixelEnabled": meta_entitled && (map.get("tracking_meta_enabled")
            .or_else(|| map.get("meta_pixel_enabled")).map_or("", String::as_str) == "true"),
        "pixelId": pixel_id,
        "pixelIds": if !meta_groups.is_empty() { group_ids(&meta_groups) }
            else if meta_entitled { public_pixel_ids(&map) } else { Vec::new() },
        "groups": meta_groups,
        "purchaseMode": or("tracking_meta_purchase_mode", "validated"),
        "validatedStatus": or("tracking_meta_validated_status", "Confirmed")}),
    );
    result.insert(
        "tiktok".into(),
        json!({
        "pixelEnabled": tiktok_entitled && (map.get("tracking_tiktok_enabled")
            .or_else(|| map.get("tiktok_pixel_enabled")).map_or("", String::as_str) == "true"),
        "pixelCode": tiktok_groups.first()
            .and_then(|g| g["browserId"].as_str().map(str::to_string))
            .unwrap_or_else(|| tiktok_code.clone()),
        "pixelCodes": group_ids(&tiktok_groups),
        "groups": tiktok_groups,
        "purchaseMode": or("tracking_tiktok_purchase_mode", "validated"),
        "validatedStatus": or("tracking_tiktok_validated_status", "Confirmed")}),
    );
    result.insert(
        "ga4".into(),
        json!({
        "enabled": !ga4_groups.is_empty(),
        "measurementId": ga4_groups.first().and_then(|g| g["browserId"].as_str()),
        "measurementIds": group_ids(&ga4_groups),
        "groups": ga4_groups}),
    );
    result.insert(
        "clarity".into(),
        json!({
        "enabled": !clarity_groups.is_empty(),
        "projectId": clarity_groups.first().and_then(|g| g["browserId"].as_str()),
        "projectIds": group_ids(&clarity_groups),
        "groups": clarity_groups}),
    );
    result.insert(
        "menu".into(),
        json!({
        "header": menu_part("header"), "mobile": menu_part("mobile"),
        "footer": {"version": 1, "configured": footer_configured,
                   "groups": footer_groups.clone(), "columns": footer_groups}}),
    );
    result.insert(
        "faq".into(),
        json!({"items": parse_json(
        Some(map.get("faq_items").map_or("[]", String::as_str)), json!([]))}),
    );
    result.insert("hours".into(), json!({
        "label": or("hours_label", "Sat-Thu 10AM-10PM, Fri 3PM-10PM"),
        "details": parse_json(Some(map.get("hours_details").map_or("[]", String::as_str)), json!([]))}));
    result.insert(
        "company".into(),
        json!({
        "name": get(&map, "company_name"), "registration": get(&map, "company_registration"),
        "certifications": get(&map, "company_certifications"),
        "teamSize": get(&map, "company_team_size"), "ceoName": get(&map, "company_ceo_name")}),
    );
    result.insert(
        "checkout".into(),
        json!({
        "districtEnabled": get(&map, "checkout_district_enabled") != "false",
        "thanaEnabled": get(&map, "checkout_thana_enabled") != "false",
        "districtRequired": get(&map, "checkout_district_required") == "true",
        "thanaRequired": get(&map, "checkout_thana_required") == "true",
        "emailEnabled": get(&map, "checkout_email_enabled") != "false",
        "emailRequired": get(&map, "checkout_email_required") == "true",
        "couponDefaultExpanded": get(&map, "checkout_coupon_default_expanded") == "true",
        "notesDefaultExpanded": get(&map, "checkout_notes_default_expanded") == "true",
        "paymentOptions": Value::Object(payment_options)}),
    );
    result.insert(
        "shippingMode".into(),
        json!(or("shipping_mode", "auto_district")),
    );
    result.insert("shippingOptions".into(), shipping_options);
    result.insert("shippingZones".into(), shipping_zones);
    result.insert(
        "districtCharges".into(),
        parse_json(
            Some(map.get("district_charges").map_or("{}", String::as_str)),
            json!({}),
        ),
    );
    result.insert(
        "catalogImageRatio".into(),
        catalog_ratio(map.get("catalogImageRatio").map(String::as_str)),
    );
    result.insert(
        "features".into(),
        json!({
        "sizeChart": get(&map, "size_chart_enabled") == "true",
        "hideOosFromArchive": get(&map, "hide_oos_products") == "true",
        "maintenanceMode": get(&map, "maintenance_mode") == "true",
        "defaultVariantSelected": get(&map, "default_variant_selected") != "false",
        "showReviews": can_use(&held, "storefront_reviews")
            && get(&map, "show_reviews") != "false"}),
    );
    // Node planFeatures = getActiveFeatures(): usable only,
    // dependency orphans dropped (hidden, not locked), `*` raw.
    result.insert(
        "planFeatures".into(),
        json!(match ctx.as_ref() {
            Some(Extension(c)) => crate::guard::active_features(
                c.record.features.as_deref(),
                c.record.is_system || c.is_system,
            ),
            None => Vec::new(),
        }),
    );
    result.insert(
        "thankYou".into(),
        json!({
        "title": get(&map, "thanks_page_title"),
        "subtitle": get(&map, "thanks_page_subtitle"),
        "description": get(&map, "thanks_page_description")}),
    );
    result.insert("deliveryInfo".into(), delivery_info);
    for (out_key, key) in [
        ("playStoreUrl", "play_store_url"),
        ("appStoreUrl", "app_store_url"),
        ("storefrontPlayStoreUrl", "storefront_play_store_url"),
        ("storefrontAppStoreUrl", "storefront_app_store_url"),
        ("adminPlayStoreUrl", "admin_play_store_url"),
        ("adminAppStoreUrl", "admin_app_store_url"),
        ("posPlayStoreUrl", "pos_play_store_url"),
        ("posAppStoreUrl", "pos_app_store_url"),
    ] {
        result.insert(out_key.into(), json!(get(&map, key)));
    }
    Ok(Json(Value::Object(result)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canonical_rules() {
        assert_eq!(canonical_origin("https://Demo.Example.com/"), "");
        assert_eq!(
            canonical_origin("https://shop.example.org"),
            "https://shop.example.org"
        );
        assert_eq!(canonical_origin("http://shop.example.org"), "");
        assert_eq!(canonical_origin("https://localhost"), "");
        assert_eq!(canonical_origin("https://shop.example.org:8443"), "");
    }
    #[test]
    fn saved_canonical_wins_over_main_host() {
        // Regression: mainHost (primary TenantDomain, present for
        // every SaaS tenant) outranked the saved canonical_domain,
        // so the settings field differed from the in-effect domain
        // and saving was a silent no-op. Node order: saved first,
        // detected domain only when unset.
        let mut map = Map2::new();
        map.insert("canonical_domain".into(), "https://shop.example.org".into());
        assert_eq!(
            resolve_canonical(&map, Some("tenant.faah.net")),
            "https://shop.example.org"
        );
        // Unset saved value: mainHost is the detected fallback.
        assert_eq!(
            resolve_canonical(&Map2::new(), Some("tenant.faah.net")),
            "https://tenant.faah.net"
        );
        // Invalid legacy saved value: falls back, never poisons.
        map.insert("canonical_domain".into(), "http://shop.example.org".into());
        assert_eq!(
            resolve_canonical(&map, Some("tenant.faah.net")),
            "https://tenant.faah.net"
        );
    }
    #[test]
    fn validate_canonical_domain_node_parity() {
        assert_eq!(validate_canonical_domain("").unwrap_or_default(), "");
        assert_eq!(validate_canonical_domain("  ").unwrap_or_default(), "");
        assert_eq!(
            validate_canonical_domain("https://Shop.Example.org/").unwrap_or_default(),
            "https://shop.example.org"
        );
        assert_eq!(
            validate_canonical_domain("https://shop.example.org:443").unwrap_or_default(),
            "https://shop.example.org"
        );
        assert_eq!(
            validate_canonical_domain("http://shop.example.org")
                .err()
                .unwrap_or_default(),
            "canonical_domain must use https:// (got http://shop.example.org)"
        );
        assert_eq!(
            validate_canonical_domain("https://shop.example.org:8443")
                .err()
                .unwrap_or_default(),
            "canonical_domain must not include a port (got :8443)"
        );
        assert_eq!(
            validate_canonical_domain("shop.example.org")
                .err()
                .unwrap_or_default(),
            "canonical_domain must be a valid URL, e.g. https://shop.example.com"
        );
        assert!(validate_canonical_domain("https://example.com").is_err());
        assert!(validate_canonical_domain("https://demo.example.com").is_err());
        assert!(validate_canonical_domain("https://user:pw@shop.example.org").is_err());
        assert!(validate_canonical_domain("https://localhost").is_err());
        assert!(validate_canonical_domain("https://192.168.1.5").is_err());
    }
}
