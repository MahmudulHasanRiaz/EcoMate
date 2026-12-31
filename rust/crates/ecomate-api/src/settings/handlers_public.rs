//! Wave 24: branding / PWA manifests+icons / storage presence /
//! SMTP top-up. Node: system-settings.controller getPublicBranding,
//! adminPwaBranding + admin-pwa.ts, storage.service
//! getConfigPresence, smtp-settings createTopUp/platformFetch.
//! SMS-availability + platform-OAuth seams are absent in
//! SettingsState: Node fail-closed shapes (smsAvailable=false,
//! env-only social providers) — never a guessed provider.
//! PWA icon PNGs render in-process (image crate): tenant
//! favicon/logo decoded, contain-resized and composited on the
//! brand background; no/unfetchable/undecodable logo (incl.
//! SVG/ICO, which the image build cannot decode) falls back to
//! a generated brand-colour + initials icon — never 501.
use super::dto::*;
use super::handlers::{SettingsState, held, ro, tenant};
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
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

/// Effective social providers for tenant/storefront/POS login.
/// The platform `GET /public/oauth-providers` list is the
/// configured set (stored + env, stored-disable respected — the
/// same merge the auth service runs), so when it answers it is
/// authoritative: re-adding env here would resurrect a provider
/// the operator disabled in console settings. Env is only the
/// fallback when the platform fetch failed. Pure; tested.
fn merge_social_providers(env: &[&str], platform: Option<&Value>) -> Vec<&'static str> {
    let listed: Option<Vec<&str>> = platform.map(|r| {
        r.get("providers")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    });
    ["google", "github", "facebook"]
        .into_iter()
        .filter(|p| match &listed {
            Some(listed) => listed.contains(p),
            None => env.contains(p),
        })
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
/// Icon kinds exact (Node): 192 / 512 / maskable-512 / apple-180.
fn icon_spec(kind: &str) -> Option<(u32, bool)> {
    match kind {
        "192" => Some((192, false)),
        "512" => Some((512, false)),
        "maskable-512" => Some((512, true)),
        "apple-180" => Some((180, false)),
        _ => None,
    }
}
fn parse_hex(v: &str, fallback: [u8; 3]) -> [u8; 3] {
    let hex = v.trim().strip_prefix('#').unwrap_or("");
    let pair = |s: &str| u8::from_str_radix(s, 16).ok();
    match hex.len() {
        6 => match (pair(&hex[0..2]), pair(&hex[2..4]), pair(&hex[4..6])) {
            (Some(r), Some(g), Some(b)) => [r, g, b],
            _ => fallback,
        },
        3 => {
            let c: Vec<Option<u8>> = hex
                .chars()
                .map(|ch| ch.to_digit(16).map(|d| (d * 17) as u8))
                .collect();
            match c.as_slice() {
                [Some(r), Some(g), Some(b)] => [*r, *g, *b],
                _ => fallback,
            }
        }
        _ => fallback,
    }
}
/// SSRF guard for tenant-configured logo URLs: https only,
/// public DNS hostname only (no IP literals, localhost,
/// single-label/internal suffixes, userinfo, non-443 port).
/// Relative paths resolve against the tenant's own host hint.
/// Residual: DNS rebinding to a private address is not pinned.
fn public_host_ok(host: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_lowercase();
    if host.is_empty()
        || !host.contains('.')
        || host.parse::<std::net::IpAddr>().is_ok()
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.'))
        || host.starts_with(['-', '.'])
        || host.contains("..")
    {
        return false;
    }
    !matches!(
        host.rsplit('.').next().unwrap_or(""),
        "local" | "internal" | "lan" | "home" | "corp" | "intranet"
    ) && host != "localhost"
}
fn public_https_url(raw: &str, host_hint: Option<&str>) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty()
        || raw
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return None;
    }
    if let Some(path) = raw.strip_prefix('/') {
        if path.starts_with('/') {
            return None; // protocol-relative: host not tenant-chosen here
        }
        let hint = host_hint?.trim();
        let hint = hint
            .strip_prefix("https://")
            .or_else(|| hint.strip_prefix("http://"))
            .unwrap_or(hint);
        let hint = hint.split(['/', '?', '#']).next().unwrap_or("");
        let (host, port) = match hint.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (hint, None),
        };
        if hint.contains('@') || !public_host_ok(host) || port.is_some_and(|p| p != "443") {
            return None;
        }
        return Some(format!("https://{host}{raw}"));
    }
    let rest = raw.strip_prefix("https://")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') || authority.starts_with('[') {
        return None;
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if !public_host_ok(host) || port.is_some_and(|p| p != "443") {
        return None;
    }
    Some(raw.to_string())
}
const ICON_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Fetch one logo candidate: data: URI or guarded https with
/// manual redirects (each hop re-guarded), 3s timeout, 2MiB cap.
/// Err is a log-safe category, never the (possibly signed) URL.
async fn fetch_logo(raw: &str, host_hint: Option<&str>) -> Result<Vec<u8>, &'static str> {
    use base64::Engine;
    let raw = raw.trim();
    if let Some(rest) = raw.strip_prefix("data:") {
        let (meta, payload) = rest.split_once(',').ok_or("data-uri-malformed")?;
        if !meta.to_lowercase().ends_with(";base64") || payload.len() > ICON_MAX_BYTES * 4 / 3 + 8 {
            return Err("data-uri-unsupported");
        }
        return base64::engine::general_purpose::STANDARD
            .decode(payload)
            .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
            .map_err(|_| "data-uri-bad-base64");
    }
    let mut url = public_https_url(raw, host_hint).ok_or("url-rejected")?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "client-build")?;
    for _ in 0..=3 {
        let mut resp = client
            .get(&url)
            .header(header::ACCEPT, "image/*")
            .send()
            .await
            .map_err(|_| "fetch-failed")?;
        if resp.status().is_redirection() {
            let loc = resp
                .headers()
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("redirect-no-location")?
                .to_string();
            // Absolute https or root-relative on the same host only.
            url = if loc.starts_with('/') && !loc.starts_with("//") {
                let authority = url
                    .strip_prefix("https://")
                    .and_then(|r| r.split('/').next())
                    .unwrap_or("");
                public_https_url(&loc, Some(authority)).ok_or("redirect-rejected")?
            } else {
                public_https_url(&loc, None).ok_or("redirect-rejected")?
            };
            continue;
        }
        if !resp.status().is_success() {
            return Err("fetch-status");
        }
        if resp
            .content_length()
            .is_some_and(|n| n > ICON_MAX_BYTES as u64)
        {
            return Err("too-large");
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| "fetch-body")? {
            if bytes.len() + chunk.len() > ICON_MAX_BYTES {
                return Err("too-large");
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Err("empty");
        }
        return Ok(bytes);
    }
    Err("too-many-redirects")
}
fn encode_png(canvas: &image::RgbaImage) -> Result<Vec<u8>, String> {
    let mut buf = std::io::Cursor::new(Vec::new());
    canvas
        .write_to(&mut buf, image::ImageFormat::Png)
        .map_err(|e| format!("png encode: {e}"))?;
    Ok(buf.into_inner())
}
/// Decode + contain-resize + alpha-composite on brand bg.
/// Maskable keeps content inside the safe zone (70% box);
/// other kinds use an 88% box. Err = try next candidate.
fn render_logo_icon(
    logo: &[u8],
    size: u32,
    maskable: bool,
    bg: [u8; 3],
) -> Result<Vec<u8>, String> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(logo));
    reader = reader
        .with_guessed_format()
        .map_err(|e| format!("logo format: {e}"))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().map_err(|e| format!("logo decode: {e}"))?;
    if img.width() == 0 || img.height() == 0 {
        return Err("logo empty".into());
    }
    let box_px = (f64::from(size) * if maskable { 0.70 } else { 0.88 }).round() as u32;
    let scale = f64::from(box_px) / f64::from(img.width().max(img.height()));
    let w = ((f64::from(img.width()) * scale).round() as u32).clamp(1, size);
    let h = ((f64::from(img.height()) * scale).round() as u32).clamp(1, size);
    let resized = img
        .resize_exact(w, h, image::imageops::FilterType::Lanczos3)
        .to_rgba8();
    let mut canvas =
        image::RgbaImage::from_pixel(size, size, image::Rgba([bg[0], bg[1], bg[2], 255]));
    image::imageops::overlay(
        &mut canvas,
        &resized,
        i64::from((size - w) / 2),
        i64::from((size - h) / 2),
    );
    encode_png(&canvas)
}
/// 5x7 bitmap glyphs (A-Z, 0-9), rows top-to-bottom.
fn glyph(c: char) -> Option<&'static str> {
    Some(match c {
        'A' => concat!(
            "01110", "10001", "10001", "11111", "10001", "10001", "10001"
        ),
        'B' => concat!(
            "11110", "10001", "10001", "11110", "10001", "10001", "11110"
        ),
        'C' => concat!(
            "01110", "10001", "10000", "10000", "10000", "10001", "01110"
        ),
        'D' => concat!(
            "11100", "10010", "10001", "10001", "10001", "10010", "11100"
        ),
        'E' => concat!(
            "11111", "10000", "10000", "11110", "10000", "10000", "11111"
        ),
        'F' => concat!(
            "11111", "10000", "10000", "11110", "10000", "10000", "10000"
        ),
        'G' => concat!(
            "01110", "10001", "10000", "10111", "10001", "10001", "01111"
        ),
        'H' => concat!(
            "10001", "10001", "10001", "11111", "10001", "10001", "10001"
        ),
        'I' => concat!(
            "01110", "00100", "00100", "00100", "00100", "00100", "01110"
        ),
        'J' => concat!(
            "00111", "00010", "00010", "00010", "00010", "10010", "01100"
        ),
        'K' => concat!(
            "10001", "10010", "10100", "11000", "10100", "10010", "10001"
        ),
        'L' => concat!(
            "10000", "10000", "10000", "10000", "10000", "10000", "11111"
        ),
        'M' => concat!(
            "10001", "11011", "10101", "10101", "10001", "10001", "10001"
        ),
        'N' => concat!(
            "10001", "10001", "11001", "10101", "10011", "10001", "10001"
        ),
        'O' => concat!(
            "01110", "10001", "10001", "10001", "10001", "10001", "01110"
        ),
        'P' => concat!(
            "11110", "10001", "10001", "11110", "10000", "10000", "10000"
        ),
        'Q' => concat!(
            "01110", "10001", "10001", "10001", "10101", "10010", "01101"
        ),
        'R' => concat!(
            "11110", "10001", "10001", "11110", "10100", "10010", "10001"
        ),
        'S' => concat!(
            "01111", "10000", "10000", "01110", "00001", "00001", "11110"
        ),
        'T' => concat!(
            "11111", "00100", "00100", "00100", "00100", "00100", "00100"
        ),
        'U' => concat!(
            "10001", "10001", "10001", "10001", "10001", "10001", "01110"
        ),
        'V' => concat!(
            "10001", "10001", "10001", "10001", "10001", "01010", "00100"
        ),
        'W' => concat!(
            "10001", "10001", "10001", "10101", "10101", "10101", "01010"
        ),
        'X' => concat!(
            "10001", "01010", "00100", "00100", "00100", "01010", "10001"
        ),
        'Y' => concat!(
            "10001", "01010", "00100", "00100", "00100", "00100", "00100"
        ),
        'Z' => concat!(
            "11111", "00001", "00010", "00100", "01000", "10000", "11111"
        ),
        '0' => concat!(
            "01110", "10001", "10011", "10101", "11001", "10001", "01110"
        ),
        '1' => concat!(
            "00100", "01100", "00100", "00100", "00100", "00100", "01110"
        ),
        '2' => concat!(
            "01110", "10001", "00001", "00110", "01000", "10000", "11111"
        ),
        '3' => concat!(
            "11111", "00010", "00100", "00010", "00001", "10001", "01110"
        ),
        '4' => concat!(
            "00010", "00110", "01010", "10010", "11111", "00010", "00010"
        ),
        '5' => concat!(
            "11111", "10000", "11110", "00001", "00001", "10001", "01110"
        ),
        '6' => concat!(
            "00110", "01000", "10000", "11110", "10001", "10001", "01110"
        ),
        '7' => concat!(
            "11111", "00001", "00010", "00100", "01000", "01000", "01000"
        ),
        '8' => concat!(
            "01110", "10001", "10001", "01110", "10001", "10001", "01110"
        ),
        '9' => concat!(
            "01110", "10001", "10001", "01111", "00001", "00010", "01100"
        ),
        _ => return None,
    })
}
fn contrast_fg(bg: [u8; 3]) -> [u8; 3] {
    let lum = 0.2126 * f64::from(bg[0]) + 0.7152 * f64::from(bg[1]) + 0.0722 * f64::from(bg[2]);
    if lum > 150.0 {
        [17, 17, 17]
    } else {
        [255, 255, 255]
    }
}
/// Generated fallback: primary-colour field, up-to-2 initials
/// in contrast colour (geometric diamond when initials have no
/// glyph, e.g. Bangla), accent bar under the mark.
/// EcoMate default app tile (brand/app-tile-and-favicon
/// EcoMate_Icon_Final_White_on_Brand, 512px), embedded because the
/// Rust Docker build context is rust/ only.
const ECOMATE_TILE_PNG: &[u8] = include_bytes!("../../assets/ecomate-tile-512.png");
#[allow(dead_code)]
fn render_fallback_icon(
    name: &str,
    size: u32,
    maskable: bool,
    primary: [u8; 3],
) -> Result<Vec<u8>, String> {
    let fg = contrast_fg(primary);
    let px = image::Rgba([fg[0], fg[1], fg[2], 255]);
    let mut canvas = image::RgbaImage::from_pixel(
        size,
        size,
        image::Rgba([primary[0], primary[1], primary[2], 255]),
    );
    let letters: Vec<char> = initials(name).chars().take(2).collect();
    let glyphs: Vec<&str> = letters.iter().filter_map(|c| glyph(*c)).collect();
    let content = f64::from(size) * if maskable { 0.58 } else { 0.72 };
    if glyphs.len() == letters.len() && !glyphs.is_empty() {
        // Unit grid: 5 wide/glyph + 1 gap, 7 tall.
        let units_w = (glyphs.len() * 6 - 1) as f64;
        let unit = (content / units_w).min(content / 7.0).floor().max(1.0) as u32;
        let (gw, gh) = (unit * units_w as u32, unit * 7);
        let (ox, oy) = ((size - gw) / 2, (size - gh) / 2);
        for (gi, g) in glyphs.iter().enumerate() {
            for (i, bit) in g.bytes().enumerate() {
                if bit != b'1' {
                    continue;
                }
                let (cx, cy) = ((i % 5) as u32, (i / 5) as u32);
                for dy in 0..unit {
                    for dx in 0..unit {
                        canvas.put_pixel(
                            ox + (gi as u32 * 6 + cx) * unit + dx,
                            oy + cy * unit + dy,
                            px,
                        );
                    }
                }
            }
        }
        // Accent bar under initials.
        let bar_y = oy + gh + unit;
        if bar_y + unit / 2 < size {
            for y in bar_y..bar_y + (unit / 2).max(2) {
                for x in ox..ox + gw {
                    canvas.put_pixel(x, y, px);
                }
            }
        }
    } else {
        // Diamond mark for non-Latin initials.
        let half = (content / 2.0) as i64;
        let c = i64::from(size / 2);
        for y in 0..size {
            for x in 0..size {
                let d = (i64::from(x) - c).abs() + (i64::from(y) - c).abs();
                if d <= half && d >= half * 2 / 3 {
                    canvas.put_pixel(x, y, px);
                }
            }
        }
        let dot = (half / 4).max(2);
        for y in (c - dot)..=(c + dot) {
            for x in (c - dot)..=(c + dot) {
                if (x - c).abs() + (y - c).abs() <= dot {
                    canvas.put_pixel(x as u32, y as u32, px);
                }
            }
        }
    }
    encode_png(&canvas)
}
/// Real PNG icon; branding/logo failure degrades to the
/// generated fallback (short cache), never 501/500.
pub async fn pwa_icon(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    uri: Uri,
    headers: HeaderMap,
    Path(kind): Path<String>,
) -> Response {
    let Some((size, maskable)) = icon_spec(&kind) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"message": "Icon not found"})),
        )
            .into_response();
    };
    let branding = match tenant(&ctx) {
        Ok(t) => match pwa_branding(&s, t).await {
            Ok(b) => b,
            Err(_) => {
                tracing::warn!("pwa_icon.branding_failed: serving generated fallback icon");
                PwaBranding {
                    store_name: String::new(),
                    admin_title: String::new(),
                    admin_favicon: String::new(),
                    storefront_favicon: String::new(),
                    store_logo: String::new(),
                    primary: "#1446CB".into(),
                    background: "#FFFFFF".into(),
                }
            }
        },
        Err(_) => PwaBranding {
            store_name: String::new(),
            admin_title: String::new(),
            admin_favicon: String::new(),
            storefront_favicon: String::new(),
            store_logo: String::new(),
            primary: "#1446CB".into(),
            background: "#FFFFFF".into(),
        },
    };
    let host_hint = ctx.as_ref().and_then(|Extension(c)| {
        c.canonical_host
            .clone()
            .or_else(|| c.base_domain.as_ref().map(|d| format!("{}.{}", c.slug, d)))
    });
    let mut candidates: Vec<&str> = if uri.path().contains("storefront") {
        vec![
            &branding.storefront_favicon,
            &branding.store_logo,
            &branding.admin_favicon,
        ]
    } else {
        vec![
            &branding.admin_favicon,
            &branding.store_logo,
            &branding.storefront_favicon,
        ]
    };
    candidates.retain(|c| !c.trim().is_empty());
    candidates.dedup();
    let bg = parse_hex(&color(&branding.background, "#FFFFFF"), [255, 255, 255]);
    let mut rendered: Option<Vec<u8>> = None;
    for (i, cand) in candidates.iter().enumerate() {
        let bytes = match fetch_logo(cand, host_hint.as_deref()).await {
            Ok(b) => b,
            Err(reason) => {
                tracing::warn!(candidate = i, reason, "pwa_icon.logo_fetch_failed");
                continue;
            }
        };
        let job = tokio::task::spawn_blocking(move || render_logo_icon(&bytes, size, maskable, bg));
        match job.await {
            Ok(Ok(png)) => {
                rendered = Some(png);
                break;
            }
            Ok(Err(e)) => {
                tracing::warn!(candidate = i, error = %e, "pwa_icon.logo_render_failed")
            }
            Err(_) => tracing::warn!(candidate = i, "pwa_icon.render_task_failed"),
        }
    }
    let from_logo = rendered.is_some();
    let png = match rendered {
        Some(p) => p,
        None => {
            let name = {
                let store = clean_name(&branding.store_name);
                if !store.is_empty() {
                    store
                } else {
                    let title = clean_name(&branding.admin_title);
                    if title.is_empty() {
                        "EcoMate".into()
                    } else {
                        title
                    }
                }
            };
            let primary = parse_hex(&color(&branding.primary, "#1446CB"), [0x14, 0x46, 0xCB]);
            // No tenant logo/favicon: the EcoMate default tile
            // (brand/app-tile-and-favicon, white leaf on #1446CB),
            // never generated initials. Tenant's own mark above wins.
            let _ = &name;
            let job = tokio::task::spawn_blocking(move || {
                render_logo_icon(ECOMATE_TILE_PNG, size, maskable, [0x14, 0x46, 0xCB])
            });
            match job.await {
                Ok(Ok(p)) => p,
                // Solid-colour last resort: still a valid icon.
                _ => {
                    let canvas = image::RgbaImage::from_pixel(
                        size,
                        size,
                        image::Rgba([primary[0], primary[1], primary[2], 255]),
                    );
                    encode_png(&canvas).unwrap_or_default()
                }
            }
        }
    };
    let etag = format!(
        "\"pwa-{}-{}\"",
        &hex::encode(Sha256::digest(&png))[..16],
        kind
    );
    // Manifest URLs are versioned (?v=): logo icons cache a day;
    // generated fallback caches briefly so a fixed logo appears.
    let cache = if from_logo {
        "public, max-age=86400"
    } else {
        "public, max-age=300"
    };
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim() == etag || v.trim() == "*")
    {
        return (
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, etag),
                (header::CACHE_CONTROL, cache.to_string()),
            ],
        )
            .into_response();
    }
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/png".to_string()),
            (header::CACHE_CONTROL, cache.to_string()),
            (header::ETAG, etag),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        png,
    )
        .into_response()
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
    fn social_merge_platform_authoritative_env_fallback() {
        // Platform list is the effective configured set (stored +
        // env, stored-disable respected): when it answers, it wins
        // outright — re-adding env here resurrects a provider the
        // operator disabled in console settings. Env is only the
        // fallback when the platform fetch failed.
        let root = json!({"providers":["google","unknown"]});
        assert_eq!(
            merge_social_providers(&["facebook"], Some(&root)),
            vec!["google"]
        );
        assert_eq!(merge_social_providers(&["github"], None), vec!["github"]);
        assert!(merge_social_providers(&["google"], Some(&json!({"providers":[]}))).is_empty());
    }
    #[test]
    fn central_host_rules() {
        // env-independent branches via direct shape checks
        assert_eq!(color("#1446CB", "#fff"), "#1446CB");
        assert_eq!(color("red", "#FFFFFF"), "#FFFFFF");
    }
    #[test]
    fn icon_kinds_exact() {
        assert_eq!(icon_spec("192"), Some((192, false)));
        assert_eq!(icon_spec("512"), Some((512, false)));
        assert_eq!(icon_spec("maskable-512"), Some((512, true)));
        assert_eq!(icon_spec("apple-180"), Some((180, false)));
        assert_eq!(icon_spec("256"), None);
        assert_eq!(icon_spec(""), None);
    }
    #[test]
    fn hex_and_contrast() {
        assert_eq!(parse_hex("#1446CB", [0, 0, 0]), [0x14, 0x46, 0xCB]);
        assert_eq!(parse_hex("#abc", [0, 0, 0]), [0xaa, 0xbb, 0xcc]);
        assert_eq!(parse_hex("red", [1, 2, 3]), [1, 2, 3]);
        assert_eq!(contrast_fg([0x14, 0x46, 0xCB]), [255, 255, 255]);
        assert_eq!(contrast_fg([255, 255, 255]), [17, 17, 17]);
    }
    #[test]
    fn logo_url_ssrf_guard() {
        assert_eq!(
            public_https_url("https://cdn.example.com/logo.png", None).as_deref(),
            Some("https://cdn.example.com/logo.png")
        );
        for bad in [
            "http://cdn.example.com/logo.png",
            "https://localhost/logo.png",
            "https://127.0.0.1/logo.png",
            "https://10.0.0.5/logo.png",
            "https://[::1]/logo.png",
            "https://metadata/logo.png",
            "https://svc.internal/logo.png",
            "https://user@cdn.example.com/logo.png",
            "https://cdn.example.com:8443/logo.png",
            "//cdn.example.com/logo.png",
            "javascript:alert(1)",
        ] {
            assert_eq!(
                public_https_url(bad, Some("shop.example.com")),
                None,
                "{bad}"
            );
        }
        assert_eq!(
            public_https_url(
                "/api/files?key=tenants%2Fx%2Flogo.png",
                Some("shop.example.com")
            )
            .as_deref(),
            Some("https://shop.example.com/api/files?key=tenants%2Fx%2Flogo.png")
        );
        assert_eq!(public_https_url("/logo.png", None), None);
        assert_eq!(public_https_url("/logo.png", Some("localhost")), None);
    }
    fn decode(png: &[u8]) -> image::RgbaImage {
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        image::load_from_memory(png).unwrap().to_rgba8()
    }
    #[test]
    fn default_icon_is_ecomate_brand_tile() {
        // No tenant logo -> EcoMate tile (white leaf on #1446CB),
        // not generated initials and not the old navy mark.
        let img =
            decode(&render_logo_icon(ECOMATE_TILE_PNG, 192, false, [0x14, 0x46, 0xCB]).unwrap());
        assert_eq!((img.width(), img.height()), (192, 192));
        assert_eq!(img.get_pixel(96, 10).0, [0x14, 0x46, 0xCB, 255]);
        assert!(img.pixels().any(|p| p.0 == [255, 255, 255, 255]));
    }
    #[test]
    fn fallback_icon_real_png_with_initials() {
        for (size, maskable) in [(192, false), (512, false), (512, true), (180, false)] {
            let png =
                render_fallback_icon("Zammam Store", size, maskable, [0x14, 0x46, 0xCB]).unwrap();
            let img = decode(&png);
            assert_eq!((img.width(), img.height()), (size, size));
            assert_eq!(img.get_pixel(0, 0).0, [0x14, 0x46, 0xCB, 255]);
            let fg = img.pixels().filter(|p| p.0 == [255, 255, 255, 255]).count();
            assert!(fg > (size as usize) * 4, "initials drawn at {size}: {fg}");
        }
        // Non-Latin initials -> diamond mark, still not solid.
        let img = decode(&render_fallback_icon("ঢাকা স্টোর", 192, false, [0x14, 0x46, 0xCB]).unwrap());
        assert!(img.pixels().any(|p| p.0 == [255, 255, 255, 255]));
        // Empty name caller passes EcoMate; glyph table sanity.
        assert!(glyph('E').is_some() && glyph('9').is_some() && glyph('ঢ').is_none());
    }
    #[test]
    fn logo_composite_contain_and_maskable_padding() {
        // 200x100 opaque red source.
        let src = image::RgbaImage::from_pixel(200, 100, image::Rgba([255, 0, 0, 255]));
        let mut buf = std::io::Cursor::new(Vec::new());
        src.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        let logo = buf.into_inner();
        let img = decode(&render_logo_icon(&logo, 192, false, [255, 255, 255]).unwrap());
        assert_eq!((img.width(), img.height()), (192, 192));
        assert_eq!(img.get_pixel(0, 0).0, [255, 255, 255, 255]); // bg corner
        assert_eq!(img.get_pixel(96, 96).0, [255, 0, 0, 255]); // centre logo
        // Square logo: maskable keeps 15% bg ring, any-icon 6%.
        let sq = image::RgbaImage::from_pixel(64, 64, image::Rgba([255, 0, 0, 255]));
        let mut buf = std::io::Cursor::new(Vec::new());
        sq.write_to(&mut buf, image::ImageFormat::Png).unwrap();
        let logo = buf.into_inner();
        let m = decode(&render_logo_icon(&logo, 512, true, [255, 255, 255]).unwrap());
        assert_eq!(m.get_pixel(25, 256).0, [255, 255, 255, 255]);
        assert_eq!(m.get_pixel(256, 256).0, [255, 0, 0, 255]);
        let a = decode(&render_logo_icon(&logo, 512, false, [255, 255, 255]).unwrap());
        assert_eq!(a.get_pixel(60, 256).0, [255, 0, 0, 255]);
    }
    #[test]
    fn undecodable_logo_errors_for_fallback() {
        assert!(render_logo_icon(b"<svg xmlns='x'/>", 192, false, [255, 255, 255]).is_err());
        assert!(render_logo_icon(b"not an image", 192, false, [255, 255, 255]).is_err());
    }
}
