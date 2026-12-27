//! Domain config registry payload: exact Node port of
//! config/domain-config.service.ts load() = env bootstrap merged
//! with stored PlatformSetting `domains`, then normalise().
//! Node evidence: main 69d487c. validate() is a boot gate in Node
//! (throws); registry read path here normalises only, matching
//! getConfig() output for any config Node booted with.

#[cfg(test)]
use std::collections::HashMap;
use std::net::IpAddr;

use serde_json::{Map, Value, json};

/// Env lookup closure type (process env in handler, map in tests).
pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

fn env_or(env: Env, name: &str) -> String {
    env(name).unwrap_or_default()
}

/// normaliseHost: trim, lower, strip scheme/path/port.
pub fn normalise_host(host: &str) -> String {
    let lower = host.trim().to_lowercase();
    let no_scheme = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or(&lower);
    let no_path = no_scheme.split('/').next().unwrap_or("");
    match no_path.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
            h.to_string()
        }
        _ => no_path.to_string(),
    }
}

/// normaliseDomain: host + strip leading www.
pub fn normalise_domain(domain: &str) -> String {
    let host = normalise_host(domain);
    host.strip_prefix("www.").unwrap_or(&host).to_string()
}

fn normalise_url(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}

/// HOSTNAME_RE: dotted labels, alnum/hyphen, no edge hyphens.
pub fn is_valid_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || !host.contains('.') {
        return false;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    })
}

/// isValidHttpUrl: URL parses with http/https protocol.
pub fn is_valid_http_url(value: &str) -> bool {
    let Some((scheme, rest)) = value.split_once("://") else {
        return false;
    };
    (scheme == "http" || scheme == "https")
        && !rest.is_empty()
        && !rest.starts_with('/')
        && !rest.contains(char::is_whitespace)
}

/// isPublicEdgeIp: public unicast only (Node ranges exact).
pub fn is_public_edge_ip(value: &str, family: u8) -> bool {
    let ip = value.trim().to_lowercase();
    let Ok(parsed) = ip.parse::<IpAddr>() else {
        return false;
    };
    match (family, parsed) {
        (4, IpAddr::V4(v4)) => {
            let [a, b, _, _] = v4.octets();
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 198 && (b == 18 || b == 19)))
        }
        (6, IpAddr::V6(_)) => {
            !(ip == "::"
                || ip == "::1"
                || ip.starts_with("fe8")
                || ip.starts_with("fe9")
                || ip.starts_with("fea")
                || ip.starts_with("feb")
                || ip.starts_with("fc")
                || ip.starts_with("fd")
                || ip.starts_with("ff")
                || ip.starts_with("::ffff:"))
        }
        _ => false,
    }
}

/// normaliseEdgeIps: trim/lower, public only, deduped in order.
pub fn normalise_edge_ips(values: &[String], family: u8) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values {
        let v = value.trim().to_lowercase();
        if is_public_edge_ip(&v, family) && !out.contains(&v) {
            out.push(v);
        }
    }
    out
}

fn derive_platform_hosts(primary: &str, app_domain: Option<&str>) -> Map<String, Value> {
    // Configured domains only: empty primary/app derives empty
    // hosts (fail-closed), never a literal domain.
    let app_base = app_domain.unwrap_or(primary);
    let sub = |label: &str, base: &str| {
        if base.is_empty() {
            String::new()
        } else {
            format!("{label}.{base}")
        }
    };
    let mut hosts = Map::new();
    hosts.insert("landing".into(), json!(sub("www", primary)));
    hosts.insert("platformAdmin".into(), json!(sub("console", app_base)));
    hosts.insert("platformApi".into(), json!(sub("api", app_base)));
    hosts.insert("webhooks".into(), json!(sub("api", app_base)));
    hosts
}

fn str_field<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Value::as_str)
}

fn string_list(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// fromEnv(): env bootstrap config (pre-normalise shape as map).
fn from_env(env: Env) -> Map<String, Value> {
    let primary_raw = normalise_domain(&env_or(env, "SAAS_PRIMARY_DOMAIN"));
    let mut primary = primary_raw;
    let base_raw = env("SAAS_BASE_DOMAINS").unwrap_or_else(|| primary.clone());
    let mut base_domains: Vec<String> = base_raw
        .split(',')
        .map(normalise_domain)
        .filter(|d| !d.is_empty())
        .collect();
    if primary.is_empty() {
        primary = base_domains.first().cloned().unwrap_or_default();
    }
    if base_domains.is_empty() && !primary.is_empty() {
        base_domains = vec![primary.clone()];
    }
    let fallback = normalise_domain(&env_or(env, "SAAS_FALLBACK_DOMAIN"));
    let cname_raw = normalise_host(&env_or(env, "SAAS_CUSTOM_DOMAIN_CNAME"));
    let cname = if cname_raw.is_empty() {
        if primary.is_empty() {
            String::new()
        } else {
            format!("cname.{primary}")
        }
    } else {
        cname_raw
    };
    let raw_app = normalise_domain(&env_or(env, "SAAS_APP_DOMAIN"));
    let app_domain = if !raw_app.is_empty() && is_valid_hostname(&raw_app) {
        Some(raw_app)
    } else {
        None
    };
    let derived = derive_platform_hosts(&primary, app_domain.as_deref());
    let env_host = |name: &str, fallback: &str| -> String {
        let raw = normalise_host(&env_or(env, name));
        if raw.is_empty() || !is_valid_hostname(&raw) {
            fallback.to_string()
        } else {
            raw
        }
    };
    let platform_api = env_host(
        "PLATFORM_API_HOST",
        derived["platformApi"].as_str().unwrap_or_default(),
    );
    let mut hosts = Map::new();
    hosts.insert(
        "landing".into(),
        json!(env_host(
            "PLATFORM_LANDING_HOST",
            derived["landing"].as_str().unwrap_or_default()
        )),
    );
    hosts.insert(
        "platformAdmin".into(),
        json!(env_host(
            "PLATFORM_ADMIN_HOST",
            derived["platformAdmin"].as_str().unwrap_or_default()
        )),
    );
    hosts.insert("platformApi".into(), json!(platform_api.clone()));
    hosts.insert("webhooks".into(), json!(platform_api));
    let env_url = |name: &str, host: &str| -> String {
        let raw = normalise_url(&env_or(env, name));
        if raw.is_empty() || !is_valid_http_url(&raw) {
            if host.is_empty() {
                String::new()
            } else {
                format!("https://{host}")
            }
        } else {
            raw
        }
    };
    let mut config = Map::new();
    config.insert("primaryDomain".into(), json!(primary));
    config.insert("baseDomains".into(), json!(base_domains));
    if let Some(app) = &app_domain {
        config.insert("appDomain".into(), json!(app));
    }
    config.insert(
        "landingUrl".into(),
        json!(env_url(
            "PLATFORM_LANDING_URL",
            hosts["landing"].as_str().unwrap_or_default()
        )),
    );
    config.insert(
        "adminUrl".into(),
        json!(env_url(
            "PLATFORM_ADMIN_URL",
            hosts["platformAdmin"].as_str().unwrap_or_default()
        )),
    );
    if !fallback.is_empty() {
        config.insert("fallbackDomain".into(), json!(fallback));
    }
    config.insert("customDomainCname".into(), json!(cname));
    config.insert(
        "customDomainEdgeIpv4".into(),
        json!(normalise_edge_ips(
            &env_or(env, "SAAS_CUSTOM_DOMAIN_EDGE_IPV4")
                .split(',')
                .map(str::to_string)
                .collect::<Vec<_>>(),
            4
        )),
    );
    config.insert(
        "customDomainEdgeIpv6".into(),
        json!(normalise_edge_ips(
            &env_or(env, "SAAS_CUSTOM_DOMAIN_EDGE_IPV6")
                .split(',')
                .map(str::to_string)
                .collect::<Vec<_>>(),
            6
        )),
    );
    config.insert(
        "allowExternalFallback".into(),
        json!(env_or(env, "SAAS_ALLOW_EXTERNAL_FALLBACK") == "true"),
    );
    config.insert(
        "primaryHealthy".into(),
        json!(env_or(env, "SAAS_PRIMARY_UNHEALTHY") != "true"),
    );
    config.insert("platformHosts".into(), Value::Object(hosts));
    config
}

/// normalise(): canonical registry domains payload.
fn normalise(config: Map<String, Value>) -> Value {
    let primary = normalise_domain(str_field(&config, "primaryDomain").unwrap_or_default());
    let mut base_domains: Vec<String> = Vec::new();
    for d in string_list(config.get("baseDomains")) {
        let d = normalise_domain(&d);
        if !d.is_empty() && is_valid_hostname(&d) && !base_domains.contains(&d) {
            base_domains.push(d);
        }
    }
    if !primary.is_empty() && !base_domains.contains(&primary) {
        base_domains.insert(0, primary.clone());
    }
    let fallback = str_field(&config, "fallbackDomain")
        .map(normalise_domain)
        .filter(|d| is_valid_hostname(d));
    let allow_external = config
        .get("allowExternalFallback")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Some(fb) = &fallback
        && allow_external
        && !base_domains.contains(fb)
    {
        base_domains.push(fb.clone());
    }
    let app_domain = str_field(&config, "appDomain")
        .map(normalise_domain)
        .filter(|d| is_valid_hostname(d));
    // Empty primary stays empty: derived hosts/CNAME/URLs are
    // empty (fail-closed) unless explicitly stored/configured.
    let primary_or_default = primary.as_str();
    let derived = derive_platform_hosts(primary_or_default, app_domain.as_deref());
    let stored_hosts = config
        .get("platformHosts")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let valid_host = |key: &str, fallback: &str| -> String {
        let host = str_field(&stored_hosts, key)
            .map(normalise_host)
            .unwrap_or_default();
        if !host.is_empty() && is_valid_hostname(&host) {
            host
        } else {
            fallback.to_string()
        }
    };
    let platform_api = valid_host(
        "platformApi",
        derived["platformApi"].as_str().unwrap_or_default(),
    );
    let mut hosts = Map::new();
    hosts.insert(
        "landing".into(),
        json!(valid_host(
            "landing",
            derived["landing"].as_str().unwrap_or_default()
        )),
    );
    hosts.insert(
        "platformAdmin".into(),
        json!(valid_host(
            "platformAdmin",
            derived["platformAdmin"].as_str().unwrap_or_default()
        )),
    );
    hosts.insert("platformApi".into(), json!(platform_api.clone()));
    hosts.insert(
        "webhooks".into(),
        json!(valid_host("webhooks", &platform_api)),
    );
    let cname_raw = normalise_host(str_field(&config, "customDomainCname").unwrap_or_default());
    let cname = if !cname_raw.is_empty() && is_valid_hostname(&cname_raw) {
        cname_raw
    } else if primary_or_default.is_empty() {
        String::new()
    } else {
        format!("cname.{primary_or_default}")
    };
    let url_or_derived = |key: &str, host: &str| -> String {
        match str_field(&config, key) {
            Some(u) if !u.is_empty() && is_valid_http_url(u) => normalise_url(u),
            _ if host.is_empty() => String::new(),
            _ => format!("https://{host}"),
        }
    };
    // Node spreads ...config first: unknown stored keys survive.
    let mut out = config.clone();
    out.insert("primaryDomain".into(), json!(primary));
    out.insert("baseDomains".into(), json!(base_domains));
    match &app_domain {
        Some(app) => {
            out.insert("appDomain".into(), json!(app));
        }
        None => {
            out.remove("appDomain");
        }
    }
    out.insert(
        "landingUrl".into(),
        json!(url_or_derived(
            "landingUrl",
            hosts["landing"].as_str().unwrap_or_default()
        )),
    );
    out.insert(
        "adminUrl".into(),
        json!(url_or_derived(
            "adminUrl",
            hosts["platformAdmin"].as_str().unwrap_or_default()
        )),
    );
    match &fallback {
        Some(fb) => {
            out.insert("fallbackDomain".into(), json!(fb));
        }
        None => {
            out.remove("fallbackDomain");
        }
    }
    out.insert("customDomainCname".into(), json!(cname));
    out.insert(
        "customDomainEdgeIpv4".into(),
        json!(normalise_edge_ips(
            &string_list(config.get("customDomainEdgeIpv4")),
            4
        )),
    );
    out.insert(
        "customDomainEdgeIpv6".into(),
        json!(normalise_edge_ips(
            &string_list(config.get("customDomainEdgeIpv6")),
            6
        )),
    );
    out.insert(
        "primaryHealthy".into(),
        json!(config.get("primaryHealthy").and_then(Value::as_bool) != Some(false)),
    );
    out.insert("platformHosts".into(), Value::Object(hosts));
    Value::Object(out)
}

/// load(): stored `domains` setting merged over env bootstrap.
/// Stored non-object / absent / unreadable = env only (Node catch).
pub fn domain_config(env: Env, stored: Option<&Value>) -> Value {
    let env_config = from_env(env);
    let Some(stored_obj) = stored.and_then(Value::as_object) else {
        return normalise(env_config);
    };
    let mut merged = env_config.clone();
    merged.remove("landingUrl");
    merged.remove("adminUrl");
    for (k, v) in stored_obj {
        merged.insert(k.clone(), v.clone());
    }
    merged.insert(
        "landingUrl".into(),
        stored_obj.get("landingUrl").cloned().unwrap_or(json!("")),
    );
    merged.insert(
        "adminUrl".into(),
        stored_obj.get("adminUrl").cloned().unwrap_or(json!("")),
    );
    let mut hosts = env_config["platformHosts"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(stored_hosts) = stored_obj.get("platformHosts").and_then(Value::as_object) {
        for (k, v) in stored_hosts {
            hosts.insert(k.clone(), v.clone());
        }
    }
    merged.insert("platformHosts".into(), Value::Object(hosts));
    normalise(merged)
}

/// Process-env backed config for the handler.
pub fn domain_config_from_process_env(stored: Option<&Value>) -> Value {
    domain_config(&|name| std::env::var(name).ok(), stored)
}

/// Test helper: config from a map.
#[cfg(test)]
pub fn domain_config_from_map(env: &HashMap<String, String>, stored: Option<&Value>) -> Value {
    domain_config(&|name| env.get(name).cloned(), stored)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_unconfigured_fails_closed() {
        // No configured primary: empty everywhere, no literal
        // domain invented (secondary rename/down safety).
        let cfg = domain_config_from_map(&HashMap::new(), None);
        assert_eq!(cfg["primaryDomain"], "");
        assert_eq!(cfg["baseDomains"], json!([]));
        assert_eq!(cfg["customDomainCname"], "");
        assert_eq!(cfg["platformHosts"]["landing"], "");
        assert_eq!(cfg["platformHosts"]["platformAdmin"], "");
        assert_eq!(cfg["platformHosts"]["platformApi"], "");
        assert_eq!(cfg["landingUrl"], "");
        assert_eq!(cfg["adminUrl"], "");
        assert_eq!(cfg["primaryHealthy"], true);
        assert!(cfg.get("appDomain").is_none());
    }

    #[test]
    fn configured_roles_derive_from_config_only() {
        // Boss-confirmed roles as CONFIG (not defaults): primary
        // tenant base, secondary alias base, platform app domain.
        let env: HashMap<String, String> = [
            ("SAAS_PRIMARY_DOMAIN", "primary.example"),
            ("SAAS_BASE_DOMAINS", "primary.example,secondary.example"),
            ("SAAS_APP_DOMAIN", "app.example"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let cfg = domain_config_from_map(&env, None);
        assert_eq!(cfg["customDomainCname"], "cname.primary.example");
        assert_eq!(cfg["platformHosts"]["platformAdmin"], "console.app.example");
        assert_eq!(cfg["platformHosts"]["platformApi"], "api.app.example");
    }

    #[test]
    fn env_app_domain_and_alias_bases() {
        let env: HashMap<String, String> = [
            ("SAAS_PRIMARY_DOMAIN", "https://www.Shop.example.com/"),
            ("SAAS_BASE_DOMAINS", "shop.example.com, alias.example.com"),
            ("SAAS_APP_DOMAIN", "app.example.net"),
            ("SAAS_CUSTOM_DOMAIN_EDGE_IPV4", "1.2.3.4, 10.0.0.1, 1.2.3.4"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let cfg = domain_config_from_map(&env, None);
        assert_eq!(cfg["primaryDomain"], "shop.example.com");
        assert_eq!(
            cfg["baseDomains"],
            json!(["shop.example.com", "alias.example.com"])
        );
        assert_eq!(cfg["appDomain"], "app.example.net");
        assert_eq!(cfg["platformHosts"]["landing"], "www.shop.example.com");
        assert_eq!(
            cfg["platformHosts"]["platformAdmin"],
            "console.app.example.net"
        );
        assert_eq!(cfg["customDomainEdgeIpv4"], json!(["1.2.3.4"]));
    }

    #[test]
    fn stored_merge_rederives_urls_and_keeps_overrides() {
        // Stored primary differs from env: URLs re-derive from stored
        // hosts, explicit stored landingUrl kept, extra keys survive.
        let stored = json!({
            "primaryDomain": "tenant.example.org",
            "baseDomains": ["tenant.example.org"],
            "landingUrl": "https://landing.example.org/",
            "futureKey": 1
        });
        let cfg = domain_config_from_map(&HashMap::new(), Some(&stored));
        assert_eq!(cfg["primaryDomain"], "tenant.example.org");
        assert_eq!(cfg["landingUrl"], "https://landing.example.org");
        // No env/stored platform host: adminUrl re-derives from
        // the stored primary, never a literal platform domain.
        assert_eq!(cfg["adminUrl"], "https://console.tenant.example.org");
        assert_eq!(cfg["futureKey"], 1);
        // Non-object stored = env bootstrap.
        let cfg = domain_config_from_map(&HashMap::new(), Some(&json!("junk")));
        assert_eq!(cfg["primaryDomain"], "");
    }

    #[test]
    fn fallback_external_joins_base_domains() {
        let stored = json!({
            "primaryDomain": "primary.example",
            "baseDomains": ["primary.example"],
            "fallbackDomain": "fallback.example.com",
            "allowExternalFallback": true,
            "primaryHealthy": false
        });
        let cfg = domain_config_from_map(&HashMap::new(), Some(&stored));
        assert_eq!(
            cfg["baseDomains"],
            json!(["primary.example", "fallback.example.com"])
        );
        assert_eq!(cfg["primaryHealthy"], false);
    }
}
