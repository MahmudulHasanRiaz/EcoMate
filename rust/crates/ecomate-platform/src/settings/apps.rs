//! App-section public views (oauth/shopify/inbox/marketing/
//! ad-tracking/org-limit) — split from value.rs. Secrets are
//! presence flags only.

use serde_json::{Map, Value, json};

use super::dto::{
    AD_PLATFORMS, LEAD_STATUSES, OAUTH_PROVIDERS, as_bool, as_string, is_graph_version,
    is_https_url, is_login_customer_id, obj, present,
};
use super::value::{Env, Rows, central_auth_host, env_trim, row};

pub fn provider_row<'a>(
    rows: &'a Rows,
    key: &str,
    section: &str,
) -> Option<&'a Map<String, Value>> {
    obj(row(rows, key).and_then(|m| m.get(section)))
}

pub fn oauth_public(rows: &Rows, env: Env) -> Value {
    let host = central_auth_host(rows, env);
    let mut providers = Map::new();
    let mut uris = Map::new();
    for p in OAUTH_PROVIDERS {
        let cfg = provider_row(rows, "oauth", p);
        let enabled = as_bool(cfg.and_then(|m| m.get("enabled")), false);
        let has_id = present(cfg.and_then(|m| m.get("clientId")));
        let has_secret = present(cfg.and_then(|m| m.get("clientSecret")));
        let upper = p.to_uppercase();
        let env_override = !env_trim(env, &format!("AUTH_{upper}_ID")).is_empty()
            && !env_trim(env, &format!("AUTH_{upper}_SECRET")).is_empty();
        providers.insert(
            p.into(),
            json!({
                "enabled": enabled, "hasClientId": has_id,
                "hasClientSecret": has_secret,
                "configured": enabled && has_id && has_secret,
                "envOverride": env_override,
            }),
        );
        uris.insert(
            p.into(),
            json!(format!("https://{host}/api/better-auth/callback/{p}")),
        );
    }
    json!({ "providers": providers, "redirectUris": uris })
}

pub fn oauth_providers_public(rows: &Rows, env: Env) -> Value {
    // Effective configured set — mirrors the auth service merge
    // (ecomate-auth oauth_settings) exactly, so every login surface
    // (console, Flutter, tenant, storefront, POS) shows the same
    // providers: stored enabled+creds, or env AUTH_*_ID/SECRET
    // complete; stored enabled:false WITH creds is an explicit
    // disable and wins over env. Anything else is unconfigured and
    // never listed (absent = hidden, never a guessed button).
    let providers: Vec<&str> = OAUTH_PROVIDERS
        .iter()
        .filter(|p| {
            let cfg = provider_row(rows, "oauth", p);
            let enabled = as_bool(cfg.and_then(|m| m.get("enabled")), false);
            let has_id = present(cfg.and_then(|m| m.get("clientId")));
            let has_secret = present(cfg.and_then(|m| m.get("clientSecret")));
            if !enabled && (has_id || has_secret) {
                return false;
            }
            let upper = p.to_uppercase();
            let env_complete = !env_trim(env, &format!("AUTH_{upper}_ID")).is_empty()
                && !env_trim(env, &format!("AUTH_{upper}_SECRET")).is_empty();
            env_complete || (enabled && has_id && has_secret)
        })
        .copied()
        .collect();
    let host = central_auth_host(rows, env);
    // Empty host hides social buttons in console; never emit
    // dead "https://auth." when domains unconfigured.
    let central = if host == "auth." || host.is_empty() {
        String::new()
    } else {
        format!("https://{host}")
    };
    json!({ "providers": providers, "centralAuthHost": central })
}

pub fn shopify_public(rows: &Rows) -> Value {
    let cfg = row(rows, "shopify_oauth");
    let enabled = as_bool(cfg.and_then(|m| m.get("enabled")), false);
    let has_id = present(cfg.and_then(|m| m.get("clientId")));
    let has_secret = present(cfg.and_then(|m| m.get("clientSecret")));
    json!({
        "enabled": enabled, "hasClientId": has_id,
        "hasClientSecret": has_secret,
        "configured": enabled && has_id && has_secret,
    })
}

fn public_base(env: Env) -> String {
    let raw = env_trim(env, "PUBLIC_API_BASE_URL");
    let raw = raw.trim_end_matches('/');
    if is_https_url(raw) {
        raw.to_string()
    } else {
        String::new()
    }
}

fn meta_missing(rows: &Rows) -> Vec<&'static str> {
    let m = provider_row(rows, "inbox_channel_apps", "meta");
    let mut missing = Vec::new();
    if !as_bool(m.and_then(|x| x.get("enabled")), false) {
        missing.push("Meta enabled");
    }
    if !present(m.and_then(|x| x.get("appId"))) {
        missing.push("Meta app ID");
    }
    if !present(m.and_then(|x| x.get("appSecret"))) {
        missing.push("Meta app secret");
    }
    if !present(m.and_then(|x| x.get("configId"))) {
        missing.push("Facebook Login configuration ID");
    }
    if !present(m.and_then(|x| x.get("verifyToken"))) {
        missing.push("Webhook verify token");
    }
    if !is_graph_version(as_string(m.and_then(|x| x.get("graphVersion")))) {
        missing.push("Graph API version (e.g. v21.0)");
    }
    missing
}

fn tiktok_missing(rows: &Rows) -> Vec<&'static str> {
    let t = provider_row(rows, "inbox_channel_apps", "tiktok");
    let mut missing = Vec::new();
    if !as_bool(t.and_then(|x| x.get("enabled")), false) {
        missing.push("TikTok enabled");
    }
    if !present(t.and_then(|x| x.get("clientId"))) {
        missing.push("TikTok client ID");
    }
    if !present(t.and_then(|x| x.get("clientSecret"))) {
        missing.push("TikTok client secret");
    }
    if !is_https_url(as_string(t.and_then(|x| x.get("authUrl")))) {
        missing.push("TikTok authorization URL (https)");
    }
    missing
}

/// Inbox readiness channels (shared by view + validation).
pub fn inbox_channels(rows: &Rows) -> Value {
    let meta = meta_missing(rows);
    let mut whatsapp = meta.clone();
    let w = provider_row(rows, "inbox_channel_apps", "whatsapp");
    if !as_bool(w.and_then(|x| x.get("enabled")), false) {
        whatsapp.push("WhatsApp enabled");
    }
    if !present(w.and_then(|x| x.get("configId"))) {
        whatsapp.push("WhatsApp Embedded Signup configuration ID");
    }
    let ready =
        |missing: &Vec<&str>| json!({ "configured": missing.is_empty(), "missing": missing });
    json!({
        "messenger": ready(&meta),
        "instagram": ready(&meta),
        "whatsapp": ready(&whatsapp),
        "tiktok": ready(&tiktok_missing(rows)),
    })
}

pub fn inbox_public(rows: &Rows, env: Env) -> Value {
    let meta = provider_row(rows, "inbox_channel_apps", "meta");
    let wa = provider_row(rows, "inbox_channel_apps", "whatsapp");
    let tt = provider_row(rows, "inbox_channel_apps", "tiktok");
    let channels = inbox_channels(rows);
    let base = public_base(env);
    let join = |path: &str| format!("{base}{path}");
    let opt = |v: Option<&Value>| {
        let s = as_string(v);
        if s.is_empty() { Value::Null } else { json!(s) }
    };
    json!({
        "meta": {
            "enabled": as_bool(meta.and_then(|m| m.get("enabled")), false),
            "hasAppId": present(meta.and_then(|m| m.get("appId"))),
            "hasAppSecret": present(meta.and_then(|m| m.get("appSecret"))),
            "hasConfigId": present(meta.and_then(|m| m.get("configId"))),
            "hasVerifyToken": present(meta.and_then(|m| m.get("verifyToken"))),
            "graphVersion": opt(meta.and_then(|m| m.get("graphVersion"))),
            "configured": meta_missing(rows).is_empty(),
        },
        "whatsapp": {
            "enabled": as_bool(wa.and_then(|m| m.get("enabled")), false),
            "hasConfigId": present(wa.and_then(|m| m.get("configId"))),
            "configured": channels["whatsapp"]["configured"],
        },
        "tiktok": {
            "enabled": as_bool(tt.and_then(|m| m.get("enabled")), false),
            "hasClientId": present(tt.and_then(|m| m.get("clientId"))),
            "hasClientSecret": present(tt.and_then(|m| m.get("clientSecret"))),
            "authUrl": opt(tt.and_then(|m| m.get("authUrl"))),
            "configured": tiktok_missing(rows).is_empty(),
        },
        "channels": channels,
        "urls": {
            "publicApiBaseUrlConfigured": !base.is_empty(),
            "oauthCallbacks": {
                "messenger": join("/api/inbox/oauth/messenger/callback"),
                "instagram": join("/api/inbox/oauth/instagram/callback"),
                "whatsapp": join("/api/inbox/oauth/whatsapp/callback"),
                "tiktok": join("/api/inbox/oauth/tiktok/callback"),
            },
            "webhooks": {
                "meta": join("/api/webhooks/inbox/meta"),
                "whatsapp": join("/api/webhooks/inbox/whatsapp"),
                "tiktok": join("/api/webhooks/inbox/tiktok"),
            },
        },
    })
}

fn marketing_missing(rows: &Rows, provider: &str) -> Vec<&'static str> {
    let cfg = provider_row(rows, "marketing_attribution_apps", provider);
    let mut missing = Vec::new();
    match provider {
        "meta" => {
            if !as_bool(cfg.and_then(|m| m.get("enabled")), false) {
                missing.push("Meta enabled");
            }
            if !present(cfg.and_then(|m| m.get("appId"))) {
                missing.push("Meta app ID");
            }
            if !present(cfg.and_then(|m| m.get("appSecret"))) {
                missing.push("Meta app secret");
            }
        }
        "google" => {
            if !as_bool(cfg.and_then(|m| m.get("enabled")), false) {
                missing.push("Google enabled");
            }
            if !present(cfg.and_then(|m| m.get("clientId"))) {
                missing.push("Google client ID");
            }
            if !present(cfg.and_then(|m| m.get("clientSecret"))) {
                missing.push("Google client secret");
            }
            if !present(cfg.and_then(|m| m.get("developerToken"))) {
                missing.push("Google Ads developer token");
            }
            let login = as_string(cfg.and_then(|m| m.get("loginCustomerId")));
            if !login.trim().is_empty() && !is_login_customer_id(login) {
                missing.push("Google login customer ID (123-456-7890)");
            }
        }
        _ => {
            if !as_bool(cfg.and_then(|m| m.get("enabled")), false) {
                missing.push("TikTok enabled");
            }
            if !present(cfg.and_then(|m| m.get("appId"))) {
                missing.push("TikTok app ID");
            }
            if !present(cfg.and_then(|m| m.get("appSecret"))) {
                missing.push("TikTok app secret");
            }
        }
    }
    missing
}

pub fn marketing_public(rows: &Rows, env: Env) -> Value {
    let base = public_base(env);
    let join = |path: &str| format!("{base}{path}");
    let meta = provider_row(rows, "marketing_attribution_apps", "meta");
    let google = provider_row(rows, "marketing_attribution_apps", "google");
    let tt = provider_row(rows, "marketing_attribution_apps", "tiktok");
    let mm = marketing_missing(rows, "meta");
    let gm = marketing_missing(rows, "google");
    let tm = marketing_missing(rows, "tiktok");
    json!({
        "meta": {
            "enabled": as_bool(meta.and_then(|m| m.get("enabled")), false),
            "hasAppId": present(meta.and_then(|m| m.get("appId"))),
            "hasAppSecret": present(meta.and_then(|m| m.get("appSecret"))),
            "configured": mm.is_empty(), "missing": mm,
        },
        "google": {
            "enabled": as_bool(google.and_then(|m| m.get("enabled")), false),
            "hasClientId": present(google.and_then(|m| m.get("clientId"))),
            "hasClientSecret": present(google.and_then(|m| m.get("clientSecret"))),
            "hasDeveloperToken": present(google.and_then(|m| m.get("developerToken"))),
            "hasLoginCustomerId": present(google.and_then(|m| m.get("loginCustomerId"))),
            "configured": gm.is_empty(), "missing": gm,
        },
        "tiktok": {
            "enabled": as_bool(tt.and_then(|m| m.get("enabled")), false),
            "hasAppId": present(tt.and_then(|m| m.get("appId"))),
            "hasAppSecret": present(tt.and_then(|m| m.get("appSecret"))),
            "configured": tm.is_empty(), "missing": tm,
        },
        "urls": {
            "publicApiBaseUrlConfigured": !base.is_empty(),
            "oauthCallbacks": {
                "meta": join("/api/marketing-attribution/oauth/meta/callback"),
                "google": join("/api/marketing-attribution/oauth/google/callback"),
                "tiktok": join("/api/marketing-attribution/oauth/tiktok/callback"),
            },
        },
    })
}

pub fn org_limit_view(rows: &Rows) -> Value {
    let raw = rows.get("organization_limit");
    let n = match raw {
        Some(Value::Number(_)) => raw.and_then(super::dto::int_value),
        Some(Value::Object(m)) => match m.get("limit") {
            Some(Value::Number(_)) => m.get("limit").and_then(super::dto::int_value),
            Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
            _ => None,
        },
        _ => None,
    };
    match n {
        Some(n) => json!({ "limit": n.clamp(1, 1000), "source": "setting" }),
        None => json!({ "limit": 5, "source": "default" }),
    }
}

/// One ad platform public view (defaults merged).
pub fn ad_platform_public(rows: &Rows, platform: &str) -> Value {
    let default_event = AD_PLATFORMS
        .iter()
        .find(|(p, _)| *p == platform)
        .map_or("Lead", |(_, e)| *e);
    let cfg = provider_row(rows, "ad_tracking", platform);
    let pixel = as_string(cfg.and_then(|m| m.get("pixelId")));
    let has_token = present(cfg.and_then(|m| m.get("accessToken")));
    let enabled = as_bool(cfg.and_then(|m| m.get("enabled")), true);
    let mode = if as_string(cfg.and_then(|m| m.get("mode"))) == "validated" {
        "validated"
    } else {
        "instant"
    };
    let trigger = as_string(cfg.and_then(|m| m.get("triggerStatus")));
    let event = as_string(cfg.and_then(|m| m.get("eventName"))).trim();
    json!({
        "pixelId": pixel,
        "hasToken": has_token,
        "configured": enabled && !pixel.trim().is_empty() && has_token,
        "mode": mode,
        "triggerStatus": if LEAD_STATUSES.contains(&trigger) { trigger } else { "QUALIFIED" },
        "eventName": if event.is_empty() { default_event } else { event },
        "enabled": enabled,
    })
}

pub fn ad_tracking_public(rows: &Rows) -> Value {
    let mut out = Map::new();
    for (platform, _) in AD_PLATFORMS {
        out.insert(platform.into(), ad_platform_public(rows, platform));
    }
    Value::Object(out)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn env_with(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |name| {
            owned
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        }
    }

    fn providers(rows: &Rows, env: Env) -> Vec<String> {
        oauth_providers_public(rows, env)["providers"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect()
    }

    #[test]
    fn oauth_providers_env_configured_is_listed() {
        // Config truth: a provider configured only via env (the auth
        // service reads AUTH_*_ID/SECRET) must appear on the console /
        // Flutter source too — never hidden while tenant login shows it.
        let rows = Rows::new();
        let env = env_with(&[
            ("AUTH_GOOGLE_ID", "id"),
            ("AUTH_GOOGLE_SECRET", "secret"),
        ]);
        assert_eq!(providers(&rows, &env), vec!["google"]);
    }

    #[test]
    fn oauth_providers_unconfigured_never_listed() {
        let rows = Rows::new();
        let env = env_with(&[("AUTH_GOOGLE_ID", "id-only")]);
        assert!(providers(&rows, &env).is_empty());
        let env = env_with(&[]);
        assert!(providers(&rows, &env).is_empty());
    }

    #[test]
    fn oauth_providers_stored_disable_with_creds_wins_over_env() {
        // Auth merge rule: stored enabled:false WITH creds disables
        // even when env is complete — the public list must match, or
        // the button renders and the flow answers PROVIDER_NOT_FOUND.
        let mut rows = Rows::new();
        rows.insert(
            "oauth".into(),
            json!({"google": {"enabled": false, "clientId": "id", "clientSecret": "shh"}}),
        );
        let env = env_with(&[
            ("AUTH_GOOGLE_ID", "id"),
            ("AUTH_GOOGLE_SECRET", "secret"),
        ]);
        assert!(providers(&rows, &env).is_empty());
    }

    #[test]
    fn oauth_providers_stored_enabled_creds_listed_without_env() {
        let mut rows = Rows::new();
        rows.insert(
            "oauth".into(),
            json!({"facebook": {"enabled": true, "clientId": "id", "clientSecret": "shh"}}),
        );
        let env = env_with(&[]);
        assert_eq!(providers(&rows, &env), vec!["facebook"]);
    }
}
