//! Wave 24: storefront config pure helpers (Node
//! getStorefrontConfig sub-ports: canonical domain, public
//! pixel projection, catalog ratio, JS number parsing).
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) type Map2 = BTreeMap<String, String>;
pub(super) fn get<'a>(m: &'a Map2, k: &str) -> &'a str {
    m.get(k).map_or("", String::as_str)
}
pub(super) fn parse_json(raw: Option<&str>, fallback: Value) -> Value {
    raw.and_then(|r| serde_json::from_str(r).ok())
        .unwrap_or(fallback)
}
pub(super) fn parse_float(raw: &str) -> f64 {
    // JS parseFloat prefix semantics (subset: leading numeric).
    let t = raw.trim_start();
    let mut end = 0;
    for (i, c) in t.char_indices() {
        if c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E') {
            end = i + c.len_utf8();
        } else {
            break;
        }
    }
    t[..end].parse().unwrap_or(f64::NAN)
}
pub(super) fn num(v: f64) -> Value {
    serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number)
}
pub(super) fn catalog_ratio(raw: Option<&str>) -> Value {
    let default = json!({"mode": "preset", "preset": "square", "scope": "all"});
    let Some(parsed) = raw.and_then(|r| serde_json::from_str::<Value>(r).ok()) else {
        return default;
    };
    let Some(obj) = parsed.as_object() else {
        return default;
    };
    let scope = obj
        .get("scope")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "product" | "combo" | "all"))
        .unwrap_or("all");
    if obj.get("mode").and_then(Value::as_str) == Some("custom")
        && obj.get("custom").is_some_and(Value::is_object)
    {
        let custom = &obj["custom"];
        let w = custom["width"].as_f64().unwrap_or(f64::NAN);
        let h = custom["height"].as_f64().unwrap_or(f64::NAN);
        if w.fract() == 0.0 && h.fract() == 0.0 && w > 0.0 && h > 0.0 && w <= 999.0 && h <= 999.0 {
            return json!({"mode": "custom", "custom": {"width": w as i64, "height": h as i64},
                "scope": scope});
        }
        return json!({"mode": "preset", "preset": "square", "scope": scope});
    }
    if obj.get("mode").and_then(Value::as_str) == Some("preset") {
        let preset = obj
            .get("preset")
            .and_then(Value::as_str)
            .filter(|p| matches!(*p, "square" | "4-3" | "3-4" | "16-9"))
            .unwrap_or("square");
        return json!({"mode": "preset", "preset": preset, "scope": scope});
    }
    json!({"mode": "preset", "preset": "square", "scope": scope})
}
pub(super) fn is_internal_host(h: &str) -> bool {
    let h = h.to_lowercase();
    let h = h.trim_start_matches('[').trim_end_matches(']');
    if matches!(h, "backend" | "localhost" | "127.0.0.1" | "::1") {
        return true;
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| p.parse::<u32>().is_ok()) {
        let (a, b) = (parts[0], parts[1].parse::<u32>().unwrap_or(0));
        return a == "10"
            || (a == "192" && parts[1] == "168")
            || (a == "172" && (16..=31).contains(&b));
    }
    false
}
/// Node parseCanonicalDomain origin or "" (ok-empty / invalid).
pub(super) fn canonical_origin(raw: &str) -> String {
    let value = raw.trim().strip_suffix('/').unwrap_or(raw.trim());
    if value.is_empty() {
        return String::new();
    }
    let Some(rest) = value.strip_prefix("https://") else {
        return String::new();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return String::new();
    }
    // port check (IPv6 bracket aware enough for Node parity here)
    let host = if let Some(end) = authority.find(']') {
        if authority.len() > end + 1 {
            return String::new(); // :port after ]
        }
        &authority[..=end]
    } else if authority.contains(':') {
        return String::new();
    } else {
        authority
    };
    let host_l = host.to_lowercase();
    if host_l == "example.com" || host_l.ends_with(".example.com") || is_internal_host(&host_l) {
        return String::new();
    }
    format!("https://{host_l}")
}
/// Node validateCanonicalDomain: strict validation +
/// normalisation on save (trailing slash stripped, host
/// lowercased, default :443 dropped); "" clears. Precise 400
/// reasons mirror Node so the admin card can show them. A value
/// accepted here always round-trips through canonical_origin, so
/// the saved field and the in-effect domain cannot diverge.
pub(super) fn validate_canonical_domain(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    let value = value.strip_suffix('/').unwrap_or(value);
    if value.is_empty() {
        return Ok(String::new());
    }
    let invalid =
        || "canonical_domain must be a valid URL, e.g. https://shop.example.com".to_string();
    if value.chars().any(char::is_whitespace) {
        return Err(invalid());
    }
    let Some((scheme, rest)) = value.split_once("://") else {
        return Err(invalid());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if scheme != "https" {
        let host = authority.rsplit('@').next().unwrap_or(authority);
        return Err(format!(
            "canonical_domain must use https:// (got {scheme}://{host})"
        ));
    }
    if authority.is_empty() {
        return Err(invalid());
    }
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };
    let (host, port) = if let Some(end) = hostport.find(']') {
        match hostport[end + 1..].strip_prefix(':') {
            Some(p) => (&hostport[..=end], Some(p)),
            None if hostport.len() == end + 1 => (hostport, None),
            None => return Err(invalid()),
        }
    } else if let Some((h, p)) = hostport.rsplit_once(':') {
        (h, Some(p))
    } else {
        (hostport, None)
    };
    if let Some(p) = port {
        // Node URL drops the default :443; any other port fails.
        if p.parse::<u32>().map_err(|_| invalid())? != 443 {
            return Err(format!(
                "canonical_domain must not include a port (got :{p})"
            ));
        }
    }
    if host.is_empty() {
        return Err("canonical_domain must include a domain, e.g. https://shop.example.com".into());
    }
    let host_l = host.to_lowercase();
    if host_l == "example.com" || host_l.ends_with(".example.com") {
        return Err(
            "canonical_domain must not be example.com — save the store\u{2019}s real public domain"
                .into(),
        );
    }
    if userinfo.is_some() {
        return Err("canonical_domain must not include a username or password".into());
    }
    if is_internal_host(&host_l) {
        return Err(format!(
            "canonical_domain must be a public domain, not an internal host (got {host_l})"
        ));
    }
    let origin = format!("https://{host_l}");
    if canonical_origin(&origin) != origin {
        return Err(invalid());
    }
    Ok(origin)
}
/// Effective canonical domain (Node resolveCanonicalDomain):
/// the saved `canonical_domain` first — saving pins it and wins
/// over detection; when unset/invalid, the tenant's primary
/// TenantDomain host (registry mainHost, the SaaS equivalent of
/// Node's CLIENT_DOMAIN derive), then CLIENT_DOMAIN. mainHost
/// must NOT outrank the saved value: every SaaS tenant has a
/// primary domain row, so that order made the settings field a
/// silent no-op and diverged from the in-effect domain.
pub(super) fn resolve_canonical(map: &Map2, main_host: Option<&str>) -> String {
    let saved = canonical_origin(get(map, "canonical_domain"));
    if !saved.is_empty() {
        return saved;
    }
    if let Some(mh) = main_host {
        let main = canonical_origin(&format!("https://{mh}"));
        if !main.is_empty() {
            return main;
        }
    }
    let client = std::env::var("CLIENT_DOMAIN").unwrap_or_default();
    let client = client.trim();
    if client.is_empty() {
        return String::new();
    }
    canonical_origin(&format!("https://{client}"))
}
/// Public Meta pixel ids (destinations.ts public projection;
/// tokens already stripped in SQL / never selected).
pub(super) fn public_pixel_ids(map: &Map2) -> Vec<String> {
    let raw = map.get("tracking_meta_destinations");
    if let Some(raw) = raw.filter(|r| !r.is_empty())
        && let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw)
    {
        let mut seen: Vec<String> = Vec::new();
        let mut out = Vec::new();
        for item in items {
            let id = item["id"].as_str().unwrap_or("").trim().to_string();
            let valid_id = !id.is_empty()
                && id.len() <= 64
                && id
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                && id
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
            if !valid_id || seen.contains(&id) {
                continue;
            }
            seen.push(id);
            if seen.len() > 10 {
                break;
            }
            let removed = item["removedAt"]
                .as_str()
                .is_some_and(|x| !x.trim().is_empty());
            let enabled = item["enabled"].as_bool().unwrap_or(true);
            let browser = item["browserPixelEnabled"].as_bool().unwrap_or(true);
            let pixel = item["pixelId"].as_str().unwrap_or("").trim();
            if !removed && enabled && browser && !pixel.is_empty() {
                out.push(pixel.to_string());
            }
        }
        if !seen.is_empty() {
            return out;
        }
    }
    let legacy = {
        let p = get(map, "tracking_meta_pixel_id").trim();
        if p.is_empty() {
            std::env::var("META_PIXEL_ID").unwrap_or_default()
        } else {
            p.to_string()
        }
    };
    let legacy = legacy.trim();
    if legacy.is_empty() {
        Vec::new()
    } else {
        vec![legacy.to_string()]
    }
}
