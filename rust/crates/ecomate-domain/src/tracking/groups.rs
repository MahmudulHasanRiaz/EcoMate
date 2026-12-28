//! Centralized tracking groups (Boss 2026-12-28): multiple groups
//! per platform (Meta / TikTok / GA4 / Clarity), one shape
//! generalized from Meta destinations. Pure logic, no IO.
//!
//! Storage: tenant `SystemSetting` key `tracking_groups`, JSON
//! `{meta:[group], tiktok:[group], ga4:[group], clarity:[group]}`.
//! A group: immutable `id` (never reused; removal is soft via
//! `removedAt`), `name`, `enabled`, `isDefault` (default groups
//! apply to every connected store/website unless a target
//! override assigns other groups), `browserEnabled`, plus
//! platform fields (browser id + server secret + test code).
//! Secrets are masked on every read (`hasAccessToken` /
//! `hasApiSecret` presence only) and merged server-side on write:
//! an empty secret in an incoming group keeps the stored one, so
//! editing a name never wipes a credential.
//!
//! Legacy compat: when `tracking_groups` is absent (or a platform
//! list is empty), groups are derived from the flat keys / Meta
//! destinations array exactly as they behaved tenant-globally —
//! every derived group is `isDefault`, so dispatch is unchanged
//! until the tenant edits groups. The migration backfills the
//! same derivation into `tracking_groups`; this runtime derivation
//! covers tenants created after the migration / pre-migration DBs.

use serde_json::{Map, Value, json};
use std::collections::HashMap;

pub const PLATFORMS: [&str; 4] = ["meta", "tiktok", "ga4", "clarity"];
/// Absolute sanity cap when the console sets no per-platform limit.
pub const HARD_CAP: usize = 50;
pub const GROUPS_KEY: &str = "tracking_groups";
/// Legacy env keys honoured by the derivation.
pub const ENV_KEYS: [&str; 5] = [
    "META_PIXEL_ID",
    "TIKTOK_PIXEL_CODE",
    "GA_MEASUREMENT_ID",
    "GA_API_SECRET",
    "GA_ADS_CONVERSION_ID",
];

/// Collect the legacy env fallbacks present in this process.
pub fn env_fallbacks() -> HashMap<String, String> {
    ENV_KEYS
        .iter()
        .filter_map(|k| {
            std::env::var(k)
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(|v| (k.to_string(), v))
        })
        .collect()
}

pub fn is_platform(p: &str) -> bool {
    PLATFORMS.contains(&p)
}

/// Console plan-limit key capping group count for a platform.
pub fn limit_key(platform: &str) -> &'static str {
    match platform {
        "meta" => "tracking_groups_meta",
        "tiktok" => "tracking_groups_tiktok",
        "ga4" => "tracking_groups_ga4",
        _ => "tracking_groups_clarity",
    }
}

/// Entitlement micro gating a platform.
pub fn feature_key(platform: &str) -> &'static str {
    match platform {
        "meta" => "integration_meta",
        "tiktok" => "integration_tiktok",
        "ga4" => "integration_ga4",
        _ => "integration_clarity",
    }
}

/// Setting keys the derivation reads (legacy flat + destinations).
pub const SOURCE_KEYS: [&str; 16] = [
    GROUPS_KEY,
    "tracking_meta_destinations",
    "tracking_meta_pixel_id",
    "tracking_meta_access_token",
    "tracking_meta_capi_token",
    "tracking_meta_test_event_code",
    "tracking_tiktok_pixel_code",
    "tracking_tiktok_pixel_id",
    "tracking_tiktok_access_token",
    "tracking_tiktok_test_code",
    "tracking_tiktok_test_mode",
    "tracking_ga4_measurement_id",
    "tracking_ga4_api_secret",
    "tracking_ga4_server_events_enabled",
    "tracking_clarity_project_id",
    "tracking_meta_enabled",
];

fn s(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap_or("").trim().to_string()
}
fn b(v: &Value, key: &str, default: bool) -> bool {
    v[key].as_bool().unwrap_or(default)
}
pub fn valid_group_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}
pub fn is_removed(g: &Value) -> bool {
    g["removedAt"]
        .as_str()
        .is_some_and(|x| !x.trim().is_empty())
}
pub fn is_live(g: &Value) -> bool {
    !is_removed(g) && b(g, "enabled", true)
}

/// Whether a group takes the server leg (CAPI / Events API / GA4
/// Measurement Protocol): live, browser id present, and a server
/// secret configured. A browser-only group (pixel with no token)
/// is valid config — it must never fail server dispatch or count
/// as a dispatched/metered server event. GA4 additionally needs
/// its server-events opt-in. Clarity is browser-only, always.
pub fn server_dispatchable(platform: &str, g: &Value) -> bool {
    if !is_live(g) || browser_id(platform, g).is_empty() {
        return false;
    }
    match platform {
        "meta" | "tiktok" => !secret(platform, g).is_empty(),
        "ga4" => b(g, "serverEventsEnabled", false) && !secret(platform, g).is_empty(),
        _ => false,
    }
}

/// Browser (public) id field per platform.
pub fn browser_id(platform: &str, g: &Value) -> String {
    match platform {
        "meta" => s(g, "pixelId"),
        "tiktok" => s(g, "pixelCode"),
        "ga4" => s(g, "measurementId"),
        _ => s(g, "projectId"),
    }
}
/// Server secret field per platform (Clarity has none).
pub fn secret(platform: &str, g: &Value) -> String {
    match platform {
        "meta" | "tiktok" => s(g, "accessToken"),
        "ga4" => s(g, "apiSecret"),
        _ => String::new(),
    }
}
fn secret_field(platform: &str) -> Option<(&'static str, &'static str)> {
    match platform {
        "meta" | "tiktok" => Some(("accessToken", "hasAccessToken")),
        "ga4" => Some(("apiSecret", "hasApiSecret")),
        _ => None,
    }
}

/// Normalize one raw group object to the canonical field set for
/// its platform. Unknown fields are dropped; missing fields get
/// the legacy defaults (enabled/browser/default all true only
/// when the caller derived it — stored groups keep explicit
/// booleans, absent = enabled, browser on, NOT default).
fn normalize(platform: &str, raw: &Value, derived_default: bool) -> Option<Value> {
    let id = s(raw, "id");
    if !valid_group_id(&id) {
        return None;
    }
    let name = {
        let n = s(raw, "name");
        if n.is_empty() { s(raw, "label") } else { n }
    };
    let mut g = Map::new();
    g.insert("id".into(), json!(id));
    g.insert("name".into(), json!(name));
    g.insert("enabled".into(), json!(b(raw, "enabled", true)));
    g.insert(
        "isDefault".into(),
        json!(raw["isDefault"].as_bool().unwrap_or(derived_default)),
    );
    g.insert(
        "browserEnabled".into(),
        json!(raw["browserEnabled"].as_bool().unwrap_or_else(|| b(
            raw,
            "browserPixelEnabled",
            true
        ))),
    );
    match platform {
        "meta" => {
            g.insert("pixelId".into(), json!(s(raw, "pixelId")));
            g.insert("accessToken".into(), json!(s(raw, "accessToken")));
            g.insert("testEventCode".into(), json!(s(raw, "testEventCode")));
            g.insert("testMode".into(), json!(b(raw, "testMode", false)));
        }
        "tiktok" => {
            let code = {
                let c = s(raw, "pixelCode");
                if c.is_empty() { s(raw, "pixelId") } else { c }
            };
            g.insert("pixelCode".into(), json!(code));
            g.insert("accessToken".into(), json!(s(raw, "accessToken")));
            let tc = {
                let c = s(raw, "testCode");
                if c.is_empty() {
                    s(raw, "testEventCode")
                } else {
                    c
                }
            };
            g.insert("testCode".into(), json!(tc));
            g.insert("testMode".into(), json!(b(raw, "testMode", false)));
        }
        "ga4" => {
            g.insert("measurementId".into(), json!(s(raw, "measurementId")));
            g.insert("apiSecret".into(), json!(s(raw, "apiSecret")));
            g.insert(
                "serverEventsEnabled".into(),
                json!(b(raw, "serverEventsEnabled", false)),
            );
        }
        _ => {
            g.insert("projectId".into(), json!(s(raw, "projectId")));
        }
    }
    // Config truth (X1): a group with no browser id can never be
    // Enabled/Default — legacy empty rows and half-typed drafts
    // must not resolve or display as live defaults.
    let browser_key = match platform {
        "meta" => "pixelId",
        "tiktok" => "pixelCode",
        "ga4" => "measurementId",
        _ => "projectId",
    };
    if g.get(browser_key)
        .and_then(Value::as_str)
        .is_none_or(|x| x.trim().is_empty())
    {
        g.insert("enabled".into(), json!(false));
        g.insert("isDefault".into(), json!(false));
    }
    if let Some((field, has)) = secret_field(platform) {
        let present = !s(raw, field).is_empty() || b(raw, has, false);
        g.insert(has.into(), json!(present));
    }
    g.insert(
        "removedAt".into(),
        raw["removedAt"]
            .as_str()
            .filter(|x| !x.trim().is_empty())
            .map(|x| json!(x))
            .unwrap_or(Value::Null),
    );
    Some(Value::Object(g))
}

fn normalize_list(platform: &str, items: &[Value], derived_default: bool) -> Vec<Value> {
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for item in items {
        let Some(g) = normalize(platform, item, derived_default) else {
            continue;
        };
        let id = s(&g, "id");
        if seen.contains(&id) {
            continue;
        }
        seen.push(id);
        out.push(g);
        if out.len() >= HARD_CAP {
            break;
        }
    }
    out
}

fn setting<'a>(map: &'a HashMap<String, String>, key: &str) -> &'a str {
    map.get(key).map(|v| v.trim()).unwrap_or("")
}

/// Derive one platform's groups from legacy flat keys /
/// destinations (pre-groups behaviour: tenant-global = default).
fn derive_legacy(
    platform: &str,
    map: &HashMap<String, String>,
    env: &HashMap<String, String>,
) -> Vec<Value> {
    let env_get = |k: &str| env.get(k).map(|v| v.trim()).unwrap_or("");
    match platform {
        "meta" => {
            let raw = setting(map, "tracking_meta_destinations");
            if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) {
                let groups = normalize_list(platform, &items, true);
                if !groups.is_empty() {
                    return groups;
                }
            }
            let pixel = {
                let p = setting(map, "tracking_meta_pixel_id");
                if p.is_empty() {
                    env_get("META_PIXEL_ID")
                } else {
                    p
                }
            };
            if pixel.is_empty() {
                return Vec::new();
            }
            let token = {
                let t = setting(map, "tracking_meta_access_token");
                if t.is_empty() {
                    setting(map, "tracking_meta_capi_token")
                } else {
                    t
                }
            };
            normalize_list(
                platform,
                &[json!({
                    "id": "default", "name": "Meta", "pixelId": pixel,
                    "accessToken": token,
                    "testEventCode": setting(map, "tracking_meta_test_event_code"),
                    "testMode": !setting(map, "tracking_meta_test_event_code").is_empty(),
                })],
                true,
            )
        }
        "tiktok" => {
            let code = {
                let c = setting(map, "tracking_tiktok_pixel_code");
                if c.is_empty() {
                    let legacy = setting(map, "tracking_tiktok_pixel_id");
                    if legacy.is_empty() {
                        env_get("TIKTOK_PIXEL_CODE")
                    } else {
                        legacy
                    }
                } else {
                    c
                }
            };
            if code.is_empty() {
                return Vec::new();
            }
            normalize_list(
                platform,
                &[json!({
                    "id": "default", "name": "TikTok", "pixelCode": code,
                    "accessToken": setting(map, "tracking_tiktok_access_token"),
                    "testCode": setting(map, "tracking_tiktok_test_code"),
                    "testMode": setting(map, "tracking_tiktok_test_mode") == "true",
                })],
                true,
            )
        }
        "ga4" => {
            let mid = {
                let m = setting(map, "tracking_ga4_measurement_id");
                if m.is_empty() {
                    env_get("GA_MEASUREMENT_ID")
                } else {
                    m
                }
            };
            if mid.is_empty() {
                return Vec::new();
            }
            let api_secret = {
                let s = setting(map, "tracking_ga4_api_secret");
                if s.is_empty() {
                    env_get("GA_API_SECRET")
                } else {
                    s
                }
            };
            normalize_list(
                platform,
                &[json!({
                    "id": "default", "name": "GA4", "measurementId": mid,
                    "apiSecret": api_secret,
                    "serverEventsEnabled":
                        setting(map, "tracking_ga4_server_events_enabled") == "true",
                })],
                true,
            )
        }
        _ => {
            let pid = setting(map, "tracking_clarity_project_id");
            if pid.is_empty() {
                return Vec::new();
            }
            normalize_list(
                platform,
                &[json!({"id": "default", "name": "Clarity", "projectId": pid})],
                true,
            )
        }
    }
}

/// All groups for a tenant from its settings map. Stored
/// `tracking_groups` wins per platform; a platform with no stored
/// list falls back to the legacy derivation (compat). A stored
/// empty list is explicit: the tenant removed every group, so no
/// legacy resurrection.
pub fn groups_from_settings(map: &HashMap<String, String>) -> Value {
    groups_from_settings_env(map, &HashMap::new())
}

/// Same, with legacy env fallbacks (META_PIXEL_ID /
/// TIKTOK_PIXEL_CODE / GA_MEASUREMENT_ID + GA_API_SECRET) for
/// pre-settings installs. Callers pass only those keys.
pub fn groups_from_settings_env(
    map: &HashMap<String, String>,
    env: &HashMap<String, String>,
) -> Value {
    let stored: Option<Value> = serde_json::from_str(setting(map, GROUPS_KEY)).ok();
    let mut out = Map::new();
    for platform in PLATFORMS {
        let list = match stored.as_ref().and_then(|v| v.get(platform)) {
            Some(Value::Array(items)) => normalize_list(platform, items, false),
            _ => derive_legacy(platform, map, env),
        };
        out.insert(platform.into(), Value::Array(list));
    }
    Value::Object(out)
}

pub fn platform_groups<'a>(groups: &'a Value, platform: &str) -> &'a [Value] {
    groups[platform]
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
}

/// Mask secrets for any admin/public read: secret field emptied,
/// presence flag kept. Never returns a stored secret.
pub fn masked(groups: &Value) -> Value {
    let mut out = groups.clone();
    for platform in PLATFORMS {
        if let Some((field, has)) = secret_field(platform)
            && let Some(items) = out[platform].as_array_mut()
        {
            for g in items {
                let present = !s(g, field).is_empty() || b(g, has, false);
                g[field] = json!("");
                g[has] = json!(present);
            }
        }
    }
    out
}

/// Merge an incoming (admin-edited, secrets masked) groups value
/// over the stored one: empty secret keeps the stored secret for
/// the same immutable id; a non-empty secret replaces it. Groups
/// absent from `incoming` for a platform keep stored state only
/// when the platform key itself is absent (partial save of the
/// platforms the tenant is entitled to); an explicit list is the
/// full new state for that platform.
pub fn merge_incoming(incoming: &Value, stored: &Value) -> Value {
    let mut out = Map::new();
    for platform in PLATFORMS {
        let Some(Value::Array(items)) = incoming.get(platform) else {
            out.insert(
                platform.into(),
                Value::Array(platform_groups(stored, platform).to_vec()),
            );
            continue;
        };
        let stored_by_id: HashMap<String, &Value> = platform_groups(stored, platform)
            .iter()
            .map(|g| (s(g, "id"), g))
            .collect();
        let mut merged = normalize_list(platform, items, false);
        if let Some((field, has)) = secret_field(platform) {
            for g in &mut merged {
                if s(g, field).is_empty()
                    && let Some(prev) = stored_by_id.get(&s(g, "id"))
                {
                    let prev_secret = s(prev, field);
                    if !prev_secret.is_empty() {
                        g[field] = json!(prev_secret);
                    }
                    g[has] = json!(!s(g, field).is_empty() || b(prev, has, false));
                }
            }
        }
        out.insert(platform.into(), Value::Array(merged));
    }
    Value::Object(out)
}

/// Validate a merged groups value before persisting. `limits`
/// maps platform -> console cap (`None` = unlimited, hard cap
/// still applies). Only live (not removed) groups count toward
/// the cap; removed ids stay reserved forever.
pub fn validate(groups: &Value, limits: &HashMap<&str, Option<i64>>) -> Vec<String> {
    let mut errors = Vec::new();
    for platform in PLATFORMS {
        let items = platform_groups(groups, platform);
        let live = items.iter().filter(|g| !is_removed(g)).count();
        let cap = limits
            .get(platform)
            .copied()
            .flatten()
            .map(|l| l.max(0) as usize)
            .unwrap_or(HARD_CAP)
            .min(HARD_CAP);
        if live > cap {
            errors.push(format!(
                "{platform}: at most {cap} tracking group(s) allowed by your plan ({live} configured)"
            ));
        }
        for g in items {
            if is_removed(g) {
                continue;
            }
            let label = {
                let n = s(g, "name");
                if n.is_empty() { s(g, "id") } else { n }
            };
            if browser_id(platform, g).is_empty() {
                errors.push(format!("{platform} group \"{label}\": id is required"));
            }
            if platform == "ga4" {
                let mid = browser_id(platform, g);
                let ok = mid.strip_prefix("G-").is_some_and(|x| {
                    (4..=20).contains(&x.len()) && x.chars().all(|c| c.is_ascii_alphanumeric())
                });
                if !mid.is_empty() && !ok {
                    errors.push(format!(
                        "ga4 group \"{label}\": measurement id must look like G-XXXXXXXXXX"
                    ));
                }
            }
        }
    }
    errors
}

/// Resolve the groups applying to one target: an explicit
/// assignment override (even empty = no groups) wins; otherwise
/// the default groups. Only live groups resolve.
pub fn resolve(groups: &Value, platform: &str, override_ids: Option<&[String]>) -> Vec<Value> {
    platform_groups(groups, platform)
        .iter()
        .filter(|g| is_live(g))
        .filter(|g| match override_ids {
            Some(ids) => ids.iter().any(|id| id == &s(g, "id")),
            None => b(g, "isDefault", false),
        })
        .cloned()
        .collect()
}

/// Target kinds an assignment can bind. `website` = EcoMate
/// Website, `landing` = landing page, `store` = any connected
/// store row, refined by kind for woo/shopify/custom.
pub const TARGET_KINDS: [&str; 6] = [
    "website",
    "landing",
    "store",
    "woocommerce",
    "shopify",
    "custom",
];

pub fn valid_target_kind(kind: &str) -> bool {
    TARGET_KINDS.contains(&kind)
}

/// Normalize a store kind (DB enum) to an assignment target kind.
pub fn store_target_kind(db_kind: &str) -> &'static str {
    match db_kind.to_ascii_uppercase().as_str() {
        "WOOCOMMERCE" => "woocommerce",
        "SHOPIFY" => "shopify",
        "CUSTOM" => "custom",
        _ => "store",
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn legacy_flat_keys_derive_default_groups() {
        let m = map(&[
            ("tracking_tiktok_pixel_code", "C123"),
            ("tracking_tiktok_access_token", "tok"),
            ("tracking_ga4_measurement_id", "G-ABC12345"),
            ("tracking_clarity_project_id", "abc123xyz"),
            ("tracking_meta_pixel_id", "111"),
            ("tracking_meta_access_token", "mtok"),
        ]);
        let g = groups_from_settings(&m);
        for p in PLATFORMS {
            let items = platform_groups(&g, p);
            assert_eq!(items.len(), 1, "{p}");
            assert_eq!(items[0]["isDefault"], json!(true), "{p}");
            assert_eq!(items[0]["id"], json!("default"), "{p}");
        }
        assert_eq!(secret("meta", &platform_groups(&g, "meta")[0]), "mtok");
    }

    #[test]
    fn meta_destinations_become_default_groups() {
        let m = map(&[(
            "tracking_meta_destinations",
            r#"[{"id":"main","label":"Main","pixelId":"1","accessToken":"t1","enabled":true,"browserPixelEnabled":true,"testEventCode":"TEST1","testMode":true},{"id":"old","label":"Old","pixelId":"2","accessToken":"t2","removedAt":"2026-01-01"}]"#,
        )]);
        let g = groups_from_settings(&m);
        let items = platform_groups(&g, "meta");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["name"], json!("Main"));
        assert_eq!(items[0]["isDefault"], json!(true));
        // Removed group never resolves.
        let resolved = resolve(&g, "meta", None);
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0]["id"], json!("main"));
    }

    #[test]
    fn stored_empty_list_blocks_legacy_resurrection() {
        let m = map(&[
            ("tracking_groups", r#"{"tiktok":[]}"#),
            ("tracking_tiktok_pixel_code", "C123"),
            ("tracking_ga4_measurement_id", "G-ABC12345"),
        ]);
        let g = groups_from_settings(&m);
        assert!(platform_groups(&g, "tiktok").is_empty());
        assert_eq!(platform_groups(&g, "ga4").len(), 1);
    }

    #[test]
    fn masked_never_leaks_and_merge_keeps_secret() {
        let stored = groups_from_settings(&map(&[(
            "tracking_groups",
            r#"{"meta":[{"id":"a","name":"A","pixelId":"1","accessToken":"secret1","enabled":true,"isDefault":true}]}"#,
        )]));
        let view = masked(&stored);
        assert_eq!(view["meta"][0]["accessToken"], json!(""));
        assert_eq!(view["meta"][0]["hasAccessToken"], json!(true));
        // Admin renames, secret left empty -> kept.
        let mut incoming = view.clone();
        incoming["meta"][0]["name"] = json!("Renamed");
        let merged = merge_incoming(&incoming, &stored);
        assert_eq!(
            secret("meta", &platform_groups(&merged, "meta")[0]),
            "secret1"
        );
        // New secret replaces.
        incoming["meta"][0]["accessToken"] = json!("secret2");
        let merged = merge_incoming(&incoming, &stored);
        assert_eq!(
            secret("meta", &platform_groups(&merged, "meta")[0]),
            "secret2"
        );
        // Platform absent from incoming keeps stored.
        let merged = merge_incoming(&json!({"tiktok": []}), &stored);
        assert_eq!(platform_groups(&merged, "meta").len(), 1);
    }

    #[test]
    fn resolve_override_beats_default_and_empty_override_is_none() {
        let g = groups_from_settings(&map(&[(
            "tracking_groups",
            r#"{"ga4":[{"id":"d","measurementId":"G-AAAA1111","isDefault":true},{"id":"x","measurementId":"G-BBBB2222"},{"id":"y","measurementId":"G-CCCC3333","enabled":false}]}"#,
        )]));
        assert_eq!(resolve(&g, "ga4", None).len(), 1);
        let ids = vec!["x".to_string(), "y".to_string()];
        let r = resolve(&g, "ga4", Some(&ids));
        assert_eq!(r.len(), 1); // y disabled
        assert_eq!(r[0]["id"], json!("x"));
        assert!(resolve(&g, "ga4", Some(&[])).is_empty());
    }

    #[test]
    fn browser_only_group_is_not_server_dispatchable() {
        let pixel_only = json!({"id": "a", "pixelId": "111",
            "enabled": true, "isDefault": true});
        assert!(!server_dispatchable("meta", &pixel_only));
        let with_token = json!({"id": "b", "pixelId": "222",
            "accessToken": "tok", "enabled": true});
        assert!(server_dispatchable("meta", &with_token));
        let ga4_off = json!({"id": "c", "measurementId": "G-AAAA1111",
            "apiSecret": "s", "enabled": true});
        assert!(!server_dispatchable("ga4", &ga4_off));
        let clarity = json!({"id": "d", "projectId": "abc",
            "enabled": true});
        assert!(!server_dispatchable("clarity", &clarity));
    }

    #[test]
    fn empty_id_group_is_never_enabled_or_default() {
        let g = groups_from_settings(&map(&[(
            "tracking_groups",
            r#"{"meta":[{"id":"a","name":"A","pixelId":"","accessToken":"","enabled":true,"isDefault":true},{"id":"b","name":"B","pixelId":"111","enabled":true,"isDefault":true}]}"#,
        )]));
        let items = platform_groups(&g, "meta");
        assert_eq!(items[0]["enabled"], json!(false));
        assert_eq!(items[0]["isDefault"], json!(false));
        assert_eq!(items[1]["enabled"], json!(true));
        assert_eq!(items[1]["isDefault"], json!(true));
        // Empty live group still blocks save until filled/removed.
        assert!(!validate(&g, &HashMap::new()).is_empty());
        assert_eq!(resolve(&g, "meta", None).len(), 1);
    }

    #[test]
    fn validate_enforces_console_limit_and_ids() {
        let g = groups_from_settings(&map(&[(
            "tracking_groups",
            r#"{"clarity":[{"id":"a","projectId":"p1"},{"id":"b","projectId":"p2"},{"id":"c","projectId":"","removedAt":"2026-01-01"}]}"#,
        )]));
        let mut limits = HashMap::new();
        limits.insert("clarity", Some(1));
        let errors = validate(&g, &limits);
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("at most 1"));
        limits.insert("clarity", Some(2));
        assert!(validate(&g, &limits).is_empty());
    }
}
