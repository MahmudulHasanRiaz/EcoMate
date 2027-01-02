//! Domain config (Node config/domain-config.service.ts): env
//! bootstrap merged with stored PlatformSetting `domains`,
//! normalise/validate/update derivation rules, host resolution,
//! DNS instructions and the probe HMAC. Value-based so the wire
//! shape is exactly Node's getConfig() object (unknown stored
//! keys survive normalise, appDomain/fallbackDomain omitted when
//! unset). Reads are per-request (Node caches at boot; a console
//! PATCH is visible immediately either way).

use serde_json::{Map, Value, json};

/// RESERVED_SLUGS (domain-config.service.ts).
pub const RESERVED_SLUGS: [&str; 14] = [
    "www",
    "api",
    "saas",
    "console",
    "admin",
    "app",
    "status",
    "docs",
    "mail",
    "webhooks",
    "cname",
    "support",
    "ecomate-support",
    "blog",
];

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

/// normaliseDomain: host minus one leading www.
pub fn normalise_domain(domain: &str) -> String {
    let host = normalise_host(domain);
    host.strip_prefix("www.").unwrap_or(&host).to_string()
}

fn normalise_url(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}

/// HOSTNAME_RE: dotted labels, alnum ends, hyphens inside.
pub fn is_valid_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || !host.contains('.') {
        return false;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label
                .bytes()
                .next()
                .is_some_and(|b| b.is_ascii_alphanumeric())
            && label
                .bytes()
                .last()
                .is_some_and(|b| b.is_ascii_alphanumeric())
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// DomainsService HOSTNAME_RE: dotted, TLD alpha 2-63.
pub fn hostname_re_ok(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || !host.contains('.') {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    let tld = labels.last().copied().unwrap_or("");
    (2..=63).contains(&tld.len())
        && tld.bytes().all(|b| b.is_ascii_lowercase())
        && labels.iter().all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_alphanumeric())
                && label
                    .bytes()
                    .last()
                    .is_some_and(|b| b.is_ascii_alphanumeric())
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// isInternalHost (domains.service).
pub fn is_internal_host(host: &str) -> bool {
    host == "localhost"
        || host == "backend"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".invalid")
        || host.ends_with(".test")
        || host.parse::<std::net::IpAddr>().is_ok()
}

/// isValidHttpUrl (scheme + parseable authority).
pub fn is_valid_http_url(value: &str) -> bool {
    let rest = match value
        .strip_prefix("http://")
        .or_else(|| value.strip_prefix("https://"))
    {
        Some(r) => r,
        None => return false,
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    !authority.is_empty() && !authority.contains(char::is_whitespace)
}

/// isPublicEdgeIp: public unicast only (Node ranges exact).
pub fn is_public_edge_ip(value: &str, family: u8) -> bool {
    let ip = value.trim().to_lowercase();
    let Ok(parsed) = ip.parse::<std::net::IpAddr>() else {
        return false;
    };
    match (family, parsed) {
        (4, std::net::IpAddr::V4(v4)) => {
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
        (6, std::net::IpAddr::V6(_)) => {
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

fn env_or(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

/// fromEnv(): env bootstrap config (pre-normalise map).
fn from_env() -> Map<String, Value> {
    let primary_raw = normalise_domain(&env_or("SAAS_PRIMARY_DOMAIN"));
    let mut primary = primary_raw;
    let base_raw = std::env::var("SAAS_BASE_DOMAINS").unwrap_or_else(|_| primary.clone());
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
    let fallback = normalise_domain(&env_or("SAAS_FALLBACK_DOMAIN"));
    let cname_raw = normalise_host(&env_or("SAAS_CUSTOM_DOMAIN_CNAME"));
    let cname = if cname_raw.is_empty() {
        if primary.is_empty() {
            String::new()
        } else {
            format!("cname.{primary}")
        }
    } else {
        cname_raw
    };
    let raw_app = normalise_domain(&env_or("SAAS_APP_DOMAIN"));
    let app_domain = if !raw_app.is_empty() && is_valid_hostname(&raw_app) {
        Some(raw_app)
    } else {
        None
    };
    let derived = derive_platform_hosts(&primary, app_domain.as_deref());
    let env_host = |name: &str, fallback: &str| -> String {
        let raw = normalise_host(&env_or(name));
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
        let raw = normalise_url(&env_or(name));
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
            &env_or("SAAS_CUSTOM_DOMAIN_EDGE_IPV4")
                .split(',')
                .map(str::to_string)
                .collect::<Vec<_>>(),
            4
        )),
    );
    config.insert(
        "customDomainEdgeIpv6".into(),
        json!(normalise_edge_ips(
            &env_or("SAAS_CUSTOM_DOMAIN_EDGE_IPV6")
                .split(',')
                .map(str::to_string)
                .collect::<Vec<_>>(),
            6
        )),
    );
    config.insert(
        "allowExternalFallback".into(),
        json!(env_or("SAAS_ALLOW_EXTERNAL_FALLBACK") == "true"),
    );
    config.insert(
        "primaryHealthy".into(),
        json!(env_or("SAAS_PRIMARY_UNHEALTHY") != "true"),
    );
    config.insert("platformHosts".into(), Value::Object(hosts));
    config
}

/// normalise(): canonical config object.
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
/// Stored non-object / absent = env only (Node catch path).
pub fn load(stored: Option<&Value>) -> Value {
    let env_config = from_env();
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

fn is_subdomain_of(host: &str, parent: &str) -> bool {
    host != parent && host.ends_with(&format!(".{parent}"))
}

/// validate(): strict checks, Node messages verbatim.
fn validate(config: &Map<String, Value>) -> Result<(), String> {
    let primary = normalise_domain(str_field(config, "primaryDomain").unwrap_or_default());
    if primary.is_empty() {
        return Err("Domain config: primaryDomain is required".into());
    }
    if !is_valid_hostname(&primary) {
        return Err(format!(
            "Domain config: primaryDomain \"{primary}\" is not a valid hostname"
        ));
    }
    let base_domains: Vec<String> = string_list(config.get("baseDomains"))
        .iter()
        .map(|d| normalise_domain(d))
        .filter(|d| !d.is_empty())
        .collect();
    if base_domains.is_empty() {
        return Err("Domain config: at least one base domain is required".into());
    }
    for base in &base_domains {
        if !is_valid_hostname(base) {
            return Err(format!(
                "Domain config: base domain \"{base}\" is not a valid hostname"
            ));
        }
    }
    if base_domains[0] != primary {
        return Err("Domain config: primaryDomain must be the first entry of baseDomains".into());
    }
    let mut seen: Vec<&String> = Vec::new();
    for base in &base_domains {
        if seen.contains(&base) {
            return Err("Domain config: baseDomains must be unique".into());
        }
        seen.push(base);
    }
    let fallback = str_field(config, "fallbackDomain")
        .map(normalise_domain)
        .filter(|d| !d.is_empty());
    if let Some(fb) = &fallback {
        if !is_valid_hostname(fb) {
            return Err(format!(
                "Domain config: fallbackDomain \"{fb}\" is not a valid hostname"
            ));
        }
        let allow_external = config
            .get("allowExternalFallback")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !base_domains.contains(fb) && !allow_external {
            return Err(
                "Domain config: fallbackDomain must be in baseDomains or allowExternalFallback must be true"
                    .into(),
            );
        }
    }
    let cname = normalise_host(str_field(config, "customDomainCname").unwrap_or_default());
    if !cname.is_empty() && !is_valid_hostname(&cname) {
        return Err("Domain config: customDomainCname must be a hostname".into());
    }
    for (field, family) in [("customDomainEdgeIpv4", 4u8), ("customDomainEdgeIpv6", 6u8)] {
        let Some(values) = config.get(field) else {
            continue;
        };
        let Some(list) = values.as_array() else {
            return Err(format!(
                "Domain config: {field} must be a list of at most 8 public IPv{family} addresses"
            ));
        };
        if list.len() > 8 {
            return Err(format!(
                "Domain config: {field} must be a list of at most 8 public IPv{family} addresses"
            ));
        }
        for value in list {
            match value.as_str() {
                Some(v) if is_public_edge_ip(v, family) => {}
                _ => {
                    return Err(format!(
                        "Domain config: {field} contains a non-public IPv{family} address"
                    ));
                }
            }
        }
    }
    let app_domain = str_field(config, "appDomain")
        .map(normalise_domain)
        .filter(|d| !d.is_empty());
    if let Some(app) = &app_domain {
        if !is_valid_hostname(app) {
            return Err(format!(
                "Domain config: appDomain \"{app}\" is not a valid hostname"
            ));
        }
        if *app == primary {
            return Err(
                "Domain config: the app domain must differ from the tenant domain (primaryDomain)"
                    .into(),
            );
        }
        if base_domains.contains(app) {
            return Err(
                "Domain config: the app domain must not be one of the tenant base domains".into(),
            );
        }
        if is_subdomain_of(app, &primary) || is_subdomain_of(&primary, app) {
            return Err(
                "Domain config: the app domain must not be a subdomain or a parent of the tenant domain"
                    .into(),
            );
        }
    }
    if let Some(hosts) = config.get("platformHosts").and_then(Value::as_object) {
        for (role, host) in hosts {
            let normalised = normalise_host(host.as_str().unwrap_or_default());
            if !normalised.is_empty() && !is_valid_hostname(&normalised) {
                return Err(format!(
                    "Domain config: {role} host \"{normalised}\" is not a valid hostname"
                ));
            }
        }
    }
    if let Some(u) = str_field(config, "landingUrl")
        && !u.is_empty()
        && !is_valid_http_url(u)
    {
        return Err("Domain config: landingUrl must be a valid http(s) URL".into());
    }
    if let Some(u) = str_field(config, "adminUrl")
        && !u.is_empty()
        && !is_valid_http_url(u)
    {
        return Err("Domain config: adminUrl must be a valid http(s) URL".into());
    }
    Ok(())
}

fn resolve_url_input(
    input: Option<&str>,
    current_value: &str,
    current_host: &str,
    next_host: &str,
) -> String {
    let derived_now = format!("https://{current_host}");
    match input {
        None => {
            if next_host != current_host {
                format!("https://{next_host}")
            } else {
                current_value.to_string()
            }
        }
        Some(raw) => {
            let explicit = normalise_url(raw);
            if explicit.is_empty() {
                format!("https://{next_host}")
            } else if explicit == derived_now {
                if next_host != current_host {
                    format!("https://{next_host}")
                } else {
                    explicit
                }
            } else {
                explicit
            }
        }
    }
}

/// update(): derivation rules + no-op form-echo filter, strict
/// validate on the merged raw config, then normalise + revalidate.
/// Err = Node BadRequest message.
pub fn update(current: &Value, input: &Map<String, Value>) -> Result<Value, String> {
    let cur = current.as_object().cloned().unwrap_or_default();
    let cur_str = |key: &str| str_field(&cur, key).unwrap_or_default().to_string();
    let primary = normalise_domain(
        str_field(input, "primaryDomain")
            .filter(|s| !s.is_empty())
            .unwrap_or(&cur_str("primaryDomain")),
    );
    let requested_base = match input.get("baseDomains") {
        Some(v) if v.as_array().is_some_and(|a| !a.is_empty()) => string_list(Some(v)),
        _ => string_list(cur.get("baseDomains")),
    };
    let mut base_domains: Vec<String> = vec![primary.clone()];
    for d in requested_base {
        let d = normalise_domain(&d);
        if !d.is_empty() && d != primary && !base_domains.contains(&d) {
            base_domains.push(d);
        }
    }
    let app_domain: Option<String> = match input.get("appDomain") {
        None => str_field(&cur, "appDomain").map(str::to_string),
        Some(v) => {
            let d = normalise_domain(v.as_str().unwrap_or_default());
            if d.is_empty() { None } else { Some(d) }
        }
    };
    let cur_app = str_field(&cur, "appDomain").map(str::to_string);
    let primary_changed = primary != cur_str("primaryDomain");
    let app_changed = app_domain != cur_app;

    let derived_now = derive_platform_hosts(&cur_str("primaryDomain"), cur_app.as_deref());
    let derived_next = derive_platform_hosts(&primary, app_domain.as_deref());
    let cur_hosts = cur
        .get("platformHosts")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut hosts_input = Map::new();
    if let Some(hosts) = input.get("platformHosts").and_then(Value::as_object) {
        for (role, value) in hosts {
            if !derived_now.contains_key(role) {
                continue;
            }
            let host = normalise_host(value.as_str().unwrap_or_default());
            if host.is_empty() {
                hosts_input.insert(
                    role.clone(),
                    derived_next.get(role).cloned().unwrap_or(Value::Null),
                );
            } else if Some(host.as_str()) != derived_now.get(role).and_then(Value::as_str) {
                hosts_input.insert(role.clone(), json!(host));
            }
        }
    }
    let mut platform_hosts = if app_changed {
        if app_domain.is_some() {
            let mut h = cur_hosts.clone();
            for role in ["platformAdmin", "platformApi", "webhooks"] {
                h.insert(role.into(), derived_next[role].clone());
            }
            h
        } else {
            derived_next.clone()
        }
    } else if primary_changed && app_domain.is_none() {
        derived_next.clone()
    } else {
        cur_hosts.clone()
    };
    for (k, v) in hosts_input {
        platform_hosts.insert(k, v);
    }

    let derived_cname_now = format!("cname.{}", cur_str("primaryDomain"));
    let cname = match input.get("customDomainCname") {
        None => {
            if primary_changed {
                format!("cname.{primary}")
            } else {
                cur_str("customDomainCname")
            }
        }
        Some(v) => {
            let raw = normalise_host(v.as_str().unwrap_or_default());
            if raw.is_empty() || raw == derived_cname_now {
                if primary_changed || raw.is_empty() {
                    format!("cname.{primary}")
                } else {
                    cur_str("customDomainCname")
                }
            } else {
                raw
            }
        }
    };

    let landing_url = resolve_url_input(
        str_field(input, "landingUrl"),
        &cur_str("landingUrl"),
        cur_hosts["landing"].as_str().unwrap_or_default(),
        platform_hosts["landing"].as_str().unwrap_or_default(),
    );
    let admin_url = resolve_url_input(
        str_field(input, "adminUrl"),
        &cur_str("adminUrl"),
        cur_hosts["platformAdmin"].as_str().unwrap_or_default(),
        platform_hosts["platformAdmin"].as_str().unwrap_or_default(),
    );

    let mut merged = Map::new();
    merged.insert("primaryDomain".into(), json!(primary));
    merged.insert("baseDomains".into(), json!(base_domains));
    if let Some(app) = &app_domain {
        merged.insert("appDomain".into(), json!(app));
    }
    merged.insert("landingUrl".into(), json!(landing_url));
    merged.insert("adminUrl".into(), json!(admin_url));
    match input.get("fallbackDomain") {
        None => {
            if let Some(fb) = str_field(&cur, "fallbackDomain") {
                merged.insert("fallbackDomain".into(), json!(fb));
            }
        }
        Some(v) => {
            let fb = normalise_domain(v.as_str().unwrap_or_default());
            if !fb.is_empty() {
                merged.insert("fallbackDomain".into(), json!(fb));
            }
        }
    }
    merged.insert("customDomainCname".into(), json!(cname));
    for field in ["customDomainEdgeIpv4", "customDomainEdgeIpv6"] {
        let value = input
            .get(field)
            .cloned()
            .unwrap_or_else(|| cur.get(field).cloned().unwrap_or_else(|| json!([])));
        merged.insert(field.into(), value);
    }
    merged.insert(
        "allowExternalFallback".into(),
        input
            .get("allowExternalFallback")
            .cloned()
            .unwrap_or_else(|| {
                cur.get("allowExternalFallback")
                    .cloned()
                    .unwrap_or(json!(false))
            }),
    );
    merged.insert(
        "primaryHealthy".into(),
        input
            .get("primaryHealthy")
            .cloned()
            .unwrap_or_else(|| cur.get("primaryHealthy").cloned().unwrap_or(json!(true))),
    );
    merged.insert("platformHosts".into(), Value::Object(platform_hosts));

    validate(&merged)?;
    let next = normalise(merged);
    if let Some(obj) = next.as_object() {
        validate(obj)?;
    }
    Ok(next)
}

/// Host resolution kind: "platform" | "tenant:{slug}" | "custom"
/// | "unknown" (Node resolveHost).
pub fn resolve_kind(config: &Value, raw_host: &str) -> String {
    let host = normalise_host(raw_host);
    let hosts = config
        .get("platformHosts")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if hosts.values().any(|v| v.as_str() == Some(host.as_str())) {
        return "platform".to_string();
    }
    if host == "saas.em.commercians.com"
        && hosts.get("platformAdmin").and_then(Value::as_str) == Some("console.em.commercians.com")
    {
        return "platform".to_string();
    }
    for base in string_list(config.get("baseDomains")) {
        if host == base {
            return "platform".to_string();
        }
        if let Some(slug) = host.strip_suffix(&format!(".{base}")) {
            if slug.is_empty() || slug.contains('.') || RESERVED_SLUGS.contains(&slug) {
                return "unknown".to_string();
            }
            return format!("tenant:{slug}");
        }
    }
    if host
        == config
            .get("customDomainCname")
            .and_then(Value::as_str)
            .unwrap_or_default()
    {
        return "platform".to_string();
    }
    "custom".to_string()
}

/// One DNS label usable as a platform subdomain label.
pub fn valid_subdomain_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    (2..=63).contains(&bytes.len())
        && bytes
            .first()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && !RESERVED_SLUGS.contains(&label)
}

fn valid_slug_part(part: &str) -> bool {
    let bytes = part.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes
            .first()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Platform subdomain label for one EcoMate Website.
///
/// Scheme (Boss, 2027-01-03): the default website keeps its own
/// slug label (`demo` -> `demo.<primary>`); every secondary
/// website is tenant-prefixed in ONE label under the configured
/// primary base (`demo` + `food` -> `demo-food.<primary>`).
/// A nested host (`food.demo.<primary>`) is never a platform
/// subdomain: it is outside the single-label wildcard/TLS and
/// slug routing, so it must not be accepted as a custom domain
/// either. A website slug already tenant-prefixed
/// (`demo-food`) is used as-is, never double-prefixed.
/// None = the combined label is not a valid DNS label
/// (over 63 chars, reserved, or a slug is not a label).
pub fn platform_subdomain_label(
    tenant_slug: &str,
    website_slug: &str,
    is_default: bool,
) -> Option<String> {
    let tenant = tenant_slug.trim().to_ascii_lowercase();
    let website = website_slug.trim().to_ascii_lowercase();
    if !valid_slug_part(&website) || (!is_default && !valid_slug_part(&tenant)) {
        return None;
    }
    let already_prefixed = website
        .strip_prefix(&format!("{tenant}-"))
        .is_some_and(valid_slug_part);
    let label = if is_default || already_prefixed {
        website
    } else {
        format!("{tenant}-{website}")
    };
    valid_subdomain_label(&label).then_some(label)
}

/// Expected platform subdomain host for a website, on the
/// configured primary base (never a literal domain).
pub fn platform_subdomain_host(
    config: &Value,
    tenant_slug: &str,
    website_slug: &str,
    is_default: bool,
) -> Option<String> {
    let primary = normalise_domain(
        config
            .get("primaryDomain")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    if primary.is_empty() {
        return None;
    }
    platform_subdomain_label(tenant_slug, website_slug, is_default)
        .map(|label| format!("{label}.{primary}"))
}

/// `(base, label)` when `host` is exactly one label under a
/// configured base domain; nested hosts return None.
pub fn single_label_under_base(config: &Value, raw_host: &str) -> Option<(String, String)> {
    let host = normalise_host(raw_host);
    for base in string_list(config.get("baseDomains")) {
        let base = normalise_domain(&base);
        if let Some(label) = host.strip_suffix(&format!(".{base}"))
            && !label.is_empty()
            && !label.contains('.')
        {
            return Some((base, label.to_string()));
        }
    }
    None
}

/// True when `host` sits under a configured base domain at any
/// depth (nested platform-looking hosts included).
pub fn under_base_domain(config: &Value, raw_host: &str) -> bool {
    let host = normalise_host(raw_host);
    string_list(config.get("baseDomains"))
        .iter()
        .any(|base| is_subdomain_of(&host, &normalise_domain(base)))
}

/// May this single label be claimed as the platform subdomain
/// of this website? Default: its own slug or the tenant slug.
/// Secondary: tenant-prefixed (`{tenant}-<label>`), where the
/// chosen part must not be a sibling website's slug (that
/// label belongs to that website's own subdomain).
pub fn platform_label_claimable(
    tenant_slug: &str,
    website_slug: &str,
    is_default: bool,
    sibling_slugs: &[String],
    label: &str,
) -> bool {
    let tenant = tenant_slug.trim().to_ascii_lowercase();
    let website = website_slug.trim().to_ascii_lowercase();
    if !valid_slug_part(&tenant) || !valid_slug_part(&website) || !valid_subdomain_label(label) {
        return false;
    }
    if is_default {
        return label == website || label == tenant;
    }
    let Some(rest) = label.strip_prefix(&format!("{tenant}-")) else {
        return false;
    };
    valid_slug_part(rest)
        && !sibling_slugs.iter().any(|s| {
            s.trim().eq_ignore_ascii_case(rest) && !s.trim().eq_ignore_ascii_case(&website)
        })
}

/// DNS instructions (DomainsService.dnsInstructions). The TXT
/// value is the verification token: Node-exact wire shape, never
/// logged by callers.
pub fn dns_instructions(config: &Value, host: &str, token: Option<&str>, is_apex: bool) -> Value {
    let txt = json!({
        "name": format!("_ecomate-verify.{host}"),
        "value": token.unwrap_or_default(),
    });
    if is_apex {
        let edge4 = string_list(config.get("customDomainEdgeIpv4"));
        let edge6 = string_list(config.get("customDomainEdgeIpv6"));
        let a: Vec<Value> = edge4
            .iter()
            .map(|v| json!({"name": host, "value": v}))
            .collect();
        let aaaa: Vec<Value> = edge6
            .iter()
            .map(|v| json!({"name": host, "value": v}))
            .collect();
        let mut records: Vec<Value> = a
            .iter()
            .map(|r| json!({"type": "A", "name": r["name"], "value": r["value"]}))
            .collect();
        records.extend(
            aaaa.iter()
                .map(|r| json!({"type": "AAAA", "name": r["name"], "value": r["value"]})),
        );
        records.push(json!({"type": "TXT", "name": txt["name"], "value": txt["value"]}));
        json!({
            "mode": "apex", "records": records, "cname": null,
            "a": a, "aaaa": aaaa, "txt": txt,
            "edgeConfigured": !edge4.is_empty() || !edge6.is_empty(),
        })
    } else {
        let cname = json!({
            "name": host,
            "value": config.get("customDomainCname").and_then(Value::as_str).unwrap_or_default(),
        });
        json!({
            "mode": "cname",
            "records": [
                {"type": "CNAME", "name": cname["name"], "value": cname["value"]},
                {"type": "TXT", "name": txt["name"], "value": txt["value"]},
            ],
            "cname": cname, "a": [], "aaaa": [], "txt": txt,
            "edgeConfigured": true,
        })
    }
}

// ── SHA-256 + HMAC (domain probe signature; no crypto dep) ─────

const SHA_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// SHA-256 digest.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(v);
        }
    }
    let mut out = [0u8; 32];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

/// SHA-256 hex (signup token hash shape).
pub fn sha256_hex(data: &str) -> String {
    sha256(data.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// HMAC-SHA256 hex (Node domainProbeSignature).
pub fn hmac_sha256_hex(key: &str, message: &str) -> String {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        key_block[..32].copy_from_slice(&sha256(key.as_bytes()));
    } else {
        key_block[..key.len()].copy_from_slice(key.as_bytes());
    }
    let inner: Vec<u8> = key_block
        .iter()
        .map(|b| b ^ 0x36)
        .chain(message.bytes())
        .collect();
    let inner_hash = sha256(&inner);
    let outer: Vec<u8> = key_block
        .iter()
        .map(|b| b ^ 0x5c)
        .chain(inner_hash)
        .collect();
    sha256(&outer).iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn host_rules() {
        assert!(hostname_re_ok("shop.example.com"));
        assert!(!hostname_re_ok("shop.example.c"));
        assert!(!hostname_re_ok("-shop.example.com"));
        assert!(is_internal_host("x.local"));
        assert!(is_public_edge_ip("1.2.3.4", 4));
        assert!(!is_public_edge_ip("192.168.1.1", 4));
        assert_eq!(
            normalise_host("HTTPS://Shop.Example.com:443/x"),
            "shop.example.com"
        );
    }

    #[test]
    fn hmac_and_sha_vectors() {
        assert_eq!(
            hmac_sha256_hex("key", "The quick brown fox jumps over the lazy dog"),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn secondary_website_subdomain_is_tenant_prefixed_single_label() {
        // Boss scheme: demo (default) + food (secondary).
        assert_eq!(
            platform_subdomain_label("demo", "demo", true).as_deref(),
            Some("demo")
        );
        assert_eq!(
            platform_subdomain_label("demo", "food", false).as_deref(),
            Some("demo-food")
        );
        // Already prefixed slug is never double-prefixed.
        assert_eq!(
            platform_subdomain_label("demo", "demo-food", false).as_deref(),
            Some("demo-food")
        );
        // Two tenants may both have a `food` website: labels differ.
        assert_ne!(
            platform_subdomain_label("demo", "food", false),
            platform_subdomain_label("acme", "food", false)
        );
        // Combined label over the 63-char DNS limit is refused,
        // never truncated into a colliding host.
        assert_eq!(
            platform_subdomain_label(&"a".repeat(40), &"b".repeat(40), false),
            None
        );
        assert_eq!(
            platform_subdomain_label("demo", "www", false).as_deref(),
            Some("demo-www")
        );
        assert_eq!(platform_subdomain_label("demo", "www", true), None);
        assert_eq!(platform_subdomain_label("", "food", false), None);

        let cfg = json!({
            "primaryDomain": "faah.net",
            "baseDomains": ["faah.net", "ecomate.bd"],
        });
        assert_eq!(
            platform_subdomain_host(&cfg, "demo", "food", false).as_deref(),
            Some("demo-food.faah.net")
        );
        assert_eq!(
            single_label_under_base(&cfg, "demo-food.faah.net"),
            Some(("faah.net".into(), "demo-food".into()))
        );
        // Nested host is under the base but never single-label:
        // food.demo.faah.net must not route/validate as platform.
        assert_eq!(single_label_under_base(&cfg, "food.demo.faah.net"), None);
        assert!(under_base_domain(&cfg, "food.demo.faah.net"));
        assert!(!under_base_domain(&cfg, "shop.example.com"));
        // resolve_kind: the secondary label is one tenant slug
        // label; the nested host is unknown, never custom.
        assert_eq!(resolve_kind(&cfg, "demo-food.faah.net"), "tenant:demo-food");
        assert_eq!(resolve_kind(&cfg, "food.demo.faah.net"), "unknown");
    }

    #[test]
    fn platform_label_claim_rules() {
        let siblings = vec!["demo".to_string(), "food".to_string(), "gur".to_string()];
        // Secondary food website: tenant-prefixed label claims.
        assert!(platform_label_claimable(
            "demo",
            "food",
            false,
            &siblings,
            "demo-food"
        ));
        // Chosen label part may differ from the website slug
        // when no sibling website owns that slug.
        assert!(platform_label_claimable(
            "demo",
            "food-lover",
            false,
            &["demo".to_string(), "food-lover".to_string()],
            "demo-food"
        ));
        // Bare website slug and another tenant's prefix do not.
        assert!(!platform_label_claimable(
            "demo", "food", false, &siblings, "food"
        ));
        assert!(!platform_label_claimable(
            "demo",
            "food",
            false,
            &siblings,
            "acme-food"
        ));
        // A sibling website's slug part belongs to that website.
        assert!(!platform_label_claimable(
            "demo", "food", false, &siblings, "demo-gur"
        ));
        // Default website: tenant slug or its own slug only.
        assert!(platform_label_claimable(
            "demo", "demo", true, &siblings, "demo"
        ));
        assert!(!platform_label_claimable(
            "demo",
            "demo",
            true,
            &siblings,
            "demo-food"
        ));
    }

    #[test]
    fn update_rejects_app_parent() {
        let current = load(None);
        let mut input = Map::new();
        input.insert("appDomain".into(), json!("primary.example"));
        assert!(update(&current, &input).is_err());
    }
}
