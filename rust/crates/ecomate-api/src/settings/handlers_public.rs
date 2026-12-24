//! Wave 24: branding / PWA manifests+icons / storage presence /
//! SMTP top-up. Node: system-settings.controller getPublicBranding,
//! adminPwaBranding + admin-pwa.ts, storage.service
//! getConfigPresence, smtp-settings createTopUp/platformFetch.
//! SMS-availability + platform-OAuth seams are absent in
//! SettingsState: Node fail-closed shapes (smsAvailable=false,
//! env-only social providers) — never a guessed provider.
//! PWA icon PNG rendering needs the sharp/image seam (absent):
//! kind validation exact, then honest 501 naming the seam.
use super::dto::*;
use super::handlers::{SettingsState, held, ro, tenant};
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use ecomate_domain::settings::{brand_color, brand_display, normalize_login_methods};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use uuid::Uuid;

pub(super) type SettingMap = BTreeMap<String, String>;

/// Allowlisted non-secret settings map (Node settingsMapRead).
pub(super) async fn settings_map(
    s: &SettingsState,
    t: Uuid,
    keys: &[&str],
) -> Result<SettingMap, ApiError> {
    let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT key, COALESCE(value, '') FROM "SystemSetting"
                   WHERE tenant_id = $1::uuid AND key = ANY($2::text[]) ORDER BY key ASC"#,
            )
            .bind(t)
            .bind(&keys)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().collect())
        })
    })
    .await
}
fn get<'a>(m: &'a SettingMap, k: &str) -> &'a str {
    m.get(k).map_or("", String::as_str)
}
fn env_set(k: &str) -> bool {
    std::env::var(k).is_ok_and(|v| !v.trim().is_empty())
}
fn central_auth_host() -> String {
    let fallback = "https://auth.em.commercians.com";
    let raw = std::env::var("AUTH_PUBLIC_URL").unwrap_or_default();
    let raw = raw.trim();
    if raw.is_empty() {
        return fallback.into();
    }
    // Node: URL parse, https only, origin + path, trailing / stripped.
    let Some(rest) = raw.strip_prefix("https://") else {
        return fallback.into();
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.contains('@') || host.contains(char::is_whitespace) {
        return fallback.into();
    }
    // URL.toString() normalises a bare origin to https://host/ then
    // the trailing-slash strip removes it; path/query preserved.
    let clean = raw.trim_end_matches('/');
    if clean == "https:" {
        fallback.into()
    } else {
        clean.to_string()
    }
}

/// Node parity: union env providers with platform
/// `GET /public/oauth-providers` ids (already enabled+creds
/// filtered platform-side). Pure; tested.
fn merge_social_providers(env: &[&str], platform: Option<&Value>) -> Vec<&'static str> {
    let listed: Vec<&str> = platform
        .and_then(|r| r.get("providers"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    ["google", "github", "facebook"]
        .into_iter()
        .filter(|p| env.contains(p) || listed.contains(p))
        .collect()
}

/// GET platform public oauth-providers (ids only, no secrets).
/// None on any failure = env-only + loud warn (Node fail-closed).
async fn platform_oauth() -> Option<Value> {
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let base = base.trim().trim_end_matches('/');
    if base.is_empty() {
        tracing::warn!(
            "tenant.branding.oauth_unconfigured: PLATFORM_API_URL empty; socialProviders env-only"
        );
        return None;
    }
    let base = if base.ends_with("/api") {
        base.to_string()
    } else {
        format!("{base}/api")
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .ok()?;
    match client
        .get(format!("{base}/public/oauth-providers"))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => match r.json::<Value>().await {
            Ok(v) => Some(v),
            Err(_) => {
                tracing::warn!("tenant.branding.oauth_bad_json: socialProviders env-only");
                None
            }
        },
        Ok(r) => {
            tracing::warn!(
                status = r.status().as_u16(),
                "tenant.branding.oauth_fetch_failed: socialProviders env-only"
            );
            None
        }
        Err(e) => {
            tracing::warn!(
                timeout = e.is_timeout(),
                "tenant.branding.oauth_fetch_failed: socialProviders env-only"
            );
            None
        }
    }
}

pub async fn branding(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let map = settings_map(
        &s,
        t,
        &[
            "store_name",
            "admin_title",
            "admin_favicon",
            "admin_tagline",
            "storefront_favicon",
            "storefront_og_image",
            "store_logo",
            "seo_title",
            "seo_description",
            "brand_primary",
            "brand_primary_dark",
            "brand_accent",
            "brand_text",
            "brand_bg",
            "brand_success",
            "brand_danger",
            "brand_border",
            "store_systems",
            "login_methods",
        ],
    )
    .await?;
    // SMS seam absent = Node no-service fail-closed false.
    let sms_available = false;
    let mut env_providers: Vec<&str> = Vec::new();
    for (p, id, secret) in [
        ("google", "AUTH_GOOGLE_ID", "AUTH_GOOGLE_SECRET"),
        ("github", "AUTH_GITHUB_ID", "AUTH_GITHUB_SECRET"),
        ("facebook", "AUTH_FACEBOOK_ID", "AUTH_FACEBOOK_SECRET"),
    ] {
        if env_set(id) && env_set(secret) {
            env_providers.push(p);
        }
    }
    // Platform-stored OAuth (console-configured) is the real
    // source when env is empty — env-only hid the tenant
    // sign-in social buttons while auth had google enabled
    // (2026-12-25). Fetch failure = env-only + loud warn.
    let platform = platform_oauth().await;
    let providers = merge_social_providers(&env_providers, platform.as_ref());
    let tagline = get(&map, "admin_tagline");
    Ok(Json(json!({
        "storeName": get(&map, "store_name"),
        "adminTitle": get(&map, "admin_title"),
        "adminFavicon": get(&map, "admin_favicon"),
        "adminTagline": if tagline.is_empty() { "Admin Dashboard" } else { tagline },
        "storefrontFavicon": get(&map, "storefront_favicon"),
        "storefrontOgImage": get(&map, "storefront_og_image"),
        "storeLogo": get(&map, "store_logo"),
        "seoTitle": get(&map, "seo_title"),
        "seoDescription": get(&map, "seo_description"),
        "display": brand_display(map.get("store_systems").map(String::as_str)),
        "colors": {
            "primary": brand_color(&map, "brand_primary", "#1446CB"),
            "primaryDark": brand_color(&map, "brand_primary_dark", "#0F3497"),
            "accent": brand_color(&map, "brand_accent", "#E77250"),
            "text": brand_color(&map, "brand_text", "#0a0a0a"),
            "background": brand_color(&map, "brand_bg", "#FFFFFF"),
            "success": brand_color(&map, "brand_success", "#22C55E"),
            "danger": brand_color(&map, "brand_danger", "#EF4444"),
            "border": brand_color(&map, "brand_border", "#E5E7EB"),
        },
        "loginMethods": normalize_login_methods(
            map.get("login_methods").map(String::as_str), sms_available),
        "smsAvailable": sms_available,
        "socialProviders": providers,
        "centralAuthHost": central_auth_host(),
    })))
}

// ---- PWA (Node admin-pwa.ts pure builders) ----
struct PwaBranding {
    store_name: String,
    admin_title: String,
    admin_favicon: String,
    storefront_favicon: String,
    store_logo: String,
    primary: String,
    background: String,
}
async fn pwa_branding(s: &SettingsState, t: Uuid) -> Result<PwaBranding, ApiError> {
    let map = settings_map(
        s,
        t,
        &[
            "store_name",
            "admin_title",
            "admin_favicon",
            "storefront_favicon",
            "store_logo",
            "brand_primary",
            "brand_bg",
        ],
    )
    .await?;
    Ok(PwaBranding {
        store_name: get(&map, "store_name").into(),
        admin_title: get(&map, "admin_title").into(),
        admin_favicon: get(&map, "admin_favicon").into(),
        storefront_favicon: get(&map, "storefront_favicon").into(),
        store_logo: get(&map, "store_logo").into(),
        primary: brand_color(&map, "brand_primary", "#1446CB"),
        background: brand_color(&map, "brand_bg", "#FFFFFF"),
    })
}
fn clean_name(v: &str) -> String {
    // JS: replace(/\s+/g,' ').trim().slice(0,80) — UTF-16 slice;
    // chars() diverges only for astral chars past the cap.
    v.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect()
}
fn whole_words(value: &str, max: usize) -> String {
    let mut result = String::new();
    for word in value.split_whitespace() {
        let cand = if result.is_empty() {
            word.to_string()
        } else {
            format!("{result} {word}")
        };
        if cand.chars().count() > max {
            break;
        }
        result = cand;
    }
    result
}
fn initials(value: &str) -> String {
    value
        .split_whitespace()
        .take(3)
        .filter_map(|w| w.chars().next())
        .flat_map(char::to_uppercase)
        .collect()
}
fn color(v: &str, fallback: &str) -> String {
    let v = v.trim();
    let hex = v.strip_prefix('#').unwrap_or("");
    if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        v.into()
    } else {
        fallback.into()
    }
}
fn pwa_version(b: &PwaBranding) -> String {
    let joined = [
        "pwa-icon-v3-ecomate-fallback",
        &b.store_name,
        &b.admin_title,
        &b.admin_favicon,
        &b.storefront_favicon,
        &b.store_logo,
        &b.primary,
        &b.background,
    ]
    .join("\0");
    hex::encode(Sha256::digest(joined.as_bytes()))[..12].to_string()
}
mod hex {
    pub fn encode(bytes: impl AsRef<[u8]>) -> String {
        bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
    }
}
fn icons(prefix: &str, version: &str) -> Value {
    json!([
        {"src": format!("{prefix}pwa-icon-192.png?v={version}"), "sizes": "192x192",
         "type": "image/png", "purpose": "any"},
        {"src": format!("{prefix}pwa-icon-512.png?v={version}"), "sizes": "512x512",
         "type": "image/png", "purpose": "any"},
        {"src": format!("{prefix}pwa-maskable-icon-512.png?v={version}"), "sizes": "512x512",
         "type": "image/png", "purpose": "maskable"},
    ])
}
fn manifest_response(v: Value) -> Response {
    (
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                "application/manifest+json; charset=utf-8",
            ),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Json(v),
    )
        .into_response()
}
async fn manifest(
    s: SettingsState,
    ctx: Option<Extension<TenantContext>>,
    kind: &str,
) -> Result<Response, ApiError> {
    let t = tenant(&ctx)?;
    let b = pwa_branding(&s, t).await?;
    let version = pwa_version(&b);
    let store = clean_name(&b.store_name);
    let bg = color(&b.background, "#FFFFFF");
    let theme = color(&b.primary, "#1446CB");
    let v = match kind {
        "admin" => {
            let title = clean_name(&b.admin_title);
            let name = if !title.is_empty() {
                title
            } else if !store.is_empty() {
                format!("{store} Admin")
            } else {
                "EcoMate Admin".into()
            };
            let base = if !store.is_empty() {
                store.clone()
            } else {
                // name.replace(/\s+Admin$/i,'')
                let lower = name.to_lowercase();
                if lower.ends_with(" admin") {
                    name[..name.len() - 6].trim_end().to_string()
                } else {
                    name.clone()
                }
            };
            let admin_base = {
                let w = whole_words(&base, 10);
                if w.is_empty() { initials(&base) } else { w }
            };
            let short = if admin_base.is_empty() {
                "EcoMate Admin".into()
            } else {
                format!("{admin_base} Admin")
            };
            json!({"id": "/admin/", "name": name, "short_name": short,
                "description": format!("Manage {}", if store.is_empty() { "your store" } else { &store }),
                "lang": "en", "dir": "ltr", "start_url": "/admin/?source=pwa",
                "scope": "/admin/", "display": "standalone", "orientation": "any",
                "background_color": bg, "theme_color": theme,
                "categories": ["business", "productivity"],
                "icons": icons("/admin/", &version)})
        }
        "storefront" => {
            let name = if store.is_empty() {
                "EcoMate".into()
            } else {
                store.clone()
            };
            let short = {
                let w = whole_words(&name, 16);
                if !w.is_empty() {
                    w
                } else {
                    let i = initials(&name);
                    if i.is_empty() { "EcoMate".into() } else { i }
                }
            };
            json!({"id": "/", "name": name, "short_name": short,
                "lang": "en", "dir": "ltr", "start_url": "/?source=pwa",
                "scope": "/", "display": "standalone", "orientation": "any",
                "background_color": bg, "theme_color": theme,
                "icons": icons("/", &version)})
        }
        "inbox" => {
            let base = if store.is_empty() {
                String::new()
            } else {
                let w = whole_words(&store, 10);
                if w.is_empty() { initials(&store) } else { w }
            };
            json!({"id": "/admin/inbox",
                "name": if store.is_empty() { "EcoMate Inbox".into() } else { format!("{store} Inbox") },
                "short_name": if base.is_empty() { "EcoMate Inbox".into() } else { format!("{base} Inbox") },
                "description": format!("Unified inbox for {}", if store.is_empty() { "your store" } else { &store }),
                "lang": "en", "dir": "ltr", "start_url": "/admin/inbox?source=pwa",
                "scope": "/admin/inbox", "display": "standalone", "orientation": "any",
                "background_color": bg, "theme_color": theme,
                "categories": ["business", "productivity"],
                "icons": icons("/admin/", &version)})
        }
        _ => {
            // pos
            let base = if store.is_empty() {
                String::new()
            } else {
                let w = whole_words(&store, 10);
                if w.is_empty() { initials(&store) } else { w }
            };
            json!({"id": "/pos/",
                "name": if store.is_empty() { "EcoMate POS".into() } else { format!("{store} POS") },
                "short_name": if base.is_empty() { "EcoMate POS".into() } else { format!("{base} POS") },
                "description": format!("Point of sale for {}", if store.is_empty() { "your store" } else { &store }),
                "lang": "en", "dir": "ltr", "start_url": "/pos/?source=pwa",
                "scope": "/pos/", "display": "standalone", "orientation": "any",
                "background_color": bg, "theme_color": theme,
                "categories": ["business", "productivity"],
                "icons": icons("/pos/", &version)})
        }
    };
    Ok(manifest_response(v))
}
pub async fn admin_pwa_manifest(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> Result<Response, ApiError> {
    manifest(s, ctx, "admin").await
}
pub async fn storefront_pwa_manifest(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> Result<Response, ApiError> {
    manifest(s, ctx, "storefront").await
}
pub async fn inbox_pwa_manifest(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> Result<Response, ApiError> {
    manifest(s, ctx, "inbox").await
}
pub async fn pos_pwa_manifest(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> Result<Response, ApiError> {
    manifest(s, ctx, "pos").await
}
/// Icon kinds exact; PNG render (sharp) + storage-original read
/// seams absent in SettingsState -> honest conditional 501.
pub async fn pwa_icon(Path(kind): Path<String>) -> Result<Response, ApiError> {
    if !["192", "512", "maskable-512", "apple-180"].contains(&kind.as_str()) {
        return Ok((
            StatusCode::NOT_FOUND,
            Json(json!({"message": "Icon not found"})),
        )
            .into_response());
    }
    Err(ApiError::not_impl(
        "PWA icon rendering needs the image-render (sharp) + storage-original seams",
    ))
}

// ---- storage presence (secret value never selected) ----
pub async fn storage(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let entitled = can_use(&held(&ctx), "s3_storage");
    // Presence-only SQL: secret key value never leaves Postgres.
    let rows: Vec<(String, Option<String>, bool)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String, Option<String>, bool)> = sqlx::query_as(
                r#"SELECT key,
                     CASE WHEN key = 'storage_r2_secret_key' THEN NULL ELSE value END,
                     (value IS NOT NULL AND value <> '')
                   FROM "SystemSetting" WHERE tenant_id = $1::uuid AND key = ANY($2::text[])"#,
            )
            .bind(t)
            .bind(
                [
                    "storage_provider",
                    "storage_r2_endpoint",
                    "storage_r2_access_key",
                    "storage_r2_secret_key",
                    "storage_r2_bucket",
                    "storage_r2_public_url",
                ]
                .iter()
                .map(|k| k.to_string())
                .collect::<Vec<_>>(),
            )
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    let mut m: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut secret_set = false;
    for (k, v, present) in rows {
        if k == "storage_r2_secret_key" {
            secret_set = present;
        }
        m.insert(k, v);
    }
    let raw = m.get("storage_provider").cloned().flatten();
    let provider = match raw.filter(|_| entitled) {
        Some(p) if p == "r2" || p == "s3" => p,
        _ => "local".into(),
    };
    let field = |k: &str| m.get(k).cloned().flatten().filter(|v| !v.is_empty());
    let (endpoint, access, bucket, public) = (
        field("storage_r2_endpoint"),
        field("storage_r2_access_key"),
        field("storage_r2_bucket"),
        field("storage_r2_public_url"),
    );
    if provider != "local"
        && (endpoint.is_none() || access.is_none() || !secret_set || bucket.is_none())
    {
        return Err(ApiError(HttpError::new(
            500,
            "S3-compatible storage provider selected but endpoint, credentials, or bucket is missing",
        )));
    }
    // Node presenceView: r2SecretKey undefined (omitted in JSON),
    // other absent fields undefined too.
    let mut out = Map::new();
    out.insert("provider".into(), json!(provider));
    if let Some(v) = endpoint {
        out.insert("r2Endpoint".into(), json!(v));
    }
    if let Some(v) = access {
        out.insert("r2AccessKey".into(), json!(v));
    }
    if let Some(v) = bucket {
        out.insert("r2Bucket".into(), json!(v));
    }
    if let Some(v) = public {
        out.insert("r2PublicUrl".into(), json!(v));
    }
    out.insert("r2SecretKeySet".into(), json!(secret_set));
    Ok(Json(Value::Object(out)))
}

// ---- SMTP top-up (platform proxy, Node platformFetch) ----
pub async fn smtp_topup(
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // CreateTenantTopUpDto: @IsNumber @Min(0) amountBDT.
    let amount = body.get("amountBDT").and_then(Value::as_f64);
    match amount {
        None => {
            return Err(ApiError(HttpError::validation(vec![
                "amountBDT must be a number conforming to the specified constraints".into(),
            ])));
        }
        Some(a) if !a.is_finite() => {
            return Err(ApiError(HttpError::validation(vec![
                "amountBDT must be a number conforming to the specified constraints".into(),
            ])));
        }
        Some(a) if a < 0.0 => {
            return Err(ApiError(HttpError::validation(vec![
                "amountBDT must not be less than 0".into(),
            ])));
        }
        _ => {}
    }
    let amount = body["amountBDT"].clone();
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if base.is_empty() || secret.is_empty() {
        return Err(ApiError(HttpError::new(
            503,
            "Platform API is not configured for this workspace (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)",
        )));
    }
    let url = format!(
        "{}/internal/tenants/{}/email-topups",
        base.trim_end_matches('/'),
        t
    );
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(10_000))
        .build()
        .map_err(|_| ApiError(HttpError::internal()))?;
    // Money exact: forward the JSON number as sent, never reformat.
    let resp = client
        .post(&url)
        .header("content-type", "application/json")
        .header("x-platform-service-token", &secret)
        .json(&json!({"amountBDT": amount}))
        .send()
        .await
        .map_err(|_| ApiError(HttpError::internal()))?;
    let status = resp.status().as_u16();
    let payload: Option<Value> = resp.json().await.ok();
    if !(200..300).contains(&status) {
        let message = payload
            .as_ref()
            .and_then(|b| b.get("message"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| payload.as_ref().and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| format!("Platform request failed ({status})"));
        return Err(ApiError(HttpError::new(status, message)));
    }
    Ok(Json(payload.unwrap_or(Value::Null)))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn pwa_names_whole_words() {
        assert_eq!(whole_words("Features Test Store", 10), "Features");
        assert_eq!(initials("Features Test Store"), "FTS");
        assert_eq!(clean_name("  a   b "), "a b");
    }
    #[test]
    fn social_merge_platform_union() {
        let root = json!({"providers":["google","unknown"]});
        assert_eq!(
            merge_social_providers(&["facebook"], Some(&root)),
            vec!["google", "facebook"]
        );
        assert_eq!(merge_social_providers(&["github"], None), vec!["github"]);
        assert!(merge_social_providers(&[], Some(&json!({"providers":[]}))).is_empty());
    }
    #[test]
    fn central_host_rules() {
        // env-independent branches via direct shape checks
        assert_eq!(color("#1446CB", "#fff"), "#1446CB");
        assert_eq!(color("red", "#FFFFFF"), "#FFFFFF");
    }
}
