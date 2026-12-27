//! Domain config + DNS instructions + probe HMAC (Node
//! config/domain-config.service.ts, domains.service
//! dnsInstructions, domain-probe.service signature).

use serde_json::Value;

use super::pure::RESERVED_SLUGS;

// ── domain config (Node getConfig subset used by tenants) ───────

/// Effective domain config: env bootstrap merged with stored
/// PlatformSetting `domains`, normalised like Node load().
#[derive(Debug, Clone)]
pub struct DomainConfig {
    pub primary_domain: String,
    pub base_domains: Vec<String>,
    pub custom_domain_cname: String,
    pub edge_ipv4: Vec<String>,
    pub edge_ipv6: Vec<String>,
    pub platform_hosts: Vec<String>,
}

/// normaliseHost: trim, lower, strip scheme/path/port/trailing dot.
pub fn normalise_host(host: &str) -> String {
    let lower = host.trim().to_lowercase();
    let no_scheme = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or(&lower);
    let no_path = no_scheme.split('/').next().unwrap_or("");
    let no_port = match no_path.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => no_path,
    };
    no_port.strip_suffix('.').unwrap_or(no_port).to_string()
}

fn normalise_domain(domain: &str) -> String {
    let host = normalise_host(domain);
    host.strip_prefix("www.").unwrap_or(&host).to_string()
}

/// HOSTNAME_RE (domains.service): dotted, TLD alpha 2-63.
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
                && !label.starts_with('-')
                && !label.ends_with('-')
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

/// isPublicEdgeIp (domain-config.service ranges exact).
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

fn string_list(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn normalise_edge_ips(values: &[String], family: u8) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values {
        let v = value.trim().to_lowercase();
        if is_public_edge_ip(&v, family) && !out.contains(&v) {
            out.push(v);
        }
    }
    out
}

impl DomainConfig {
    /// Env bootstrap + stored merge + normalise (subset: primary,
    /// baseDomains, fallback, cname, edge IPs, platform hosts).
    pub fn load(stored: Option<&Value>) -> Self {
        let env = |name: &str| std::env::var(name).unwrap_or_default();
        let primary_env = normalise_domain(&env("SAAS_PRIMARY_DOMAIN"));
        let mut primary = primary_env;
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
        let mut fallback = normalise_domain(&env("SAAS_FALLBACK_DOMAIN"));
        let mut allow_external = env("SAAS_ALLOW_EXTERNAL_FALLBACK") == "true";
        let cname_env = normalise_host(&env("SAAS_CUSTOM_DOMAIN_CNAME"));
        let mut cname = if cname_env.is_empty() {
            if primary.is_empty() {
                String::new()
            } else {
                format!("cname.{primary}")
            }
        } else {
            cname_env
        };
        let mut edge4: Vec<String> = env("SAAS_CUSTOM_DOMAIN_EDGE_IPV4")
            .split(',')
            .map(str::to_string)
            .collect();
        let mut edge6: Vec<String> = env("SAAS_CUSTOM_DOMAIN_EDGE_IPV6")
            .split(',')
            .map(str::to_string)
            .collect();
        let mut app_domain = {
            let raw = normalise_domain(&env("SAAS_APP_DOMAIN"));
            if !raw.is_empty() && hostname_re_ok(&raw) {
                Some(raw)
            } else {
                None
            }
        };
        let mut stored_hosts: Vec<(String, String)> = Vec::new();
        if let Some(obj) = stored.and_then(Value::as_object) {
            if let Some(v) = obj.get("primaryDomain").and_then(Value::as_str) {
                primary = normalise_domain(v);
            }
            if obj.contains_key("baseDomains") {
                base_domains = string_list(obj.get("baseDomains"))
                    .iter()
                    .map(|d| normalise_domain(d))
                    .collect();
            }
            if let Some(v) = obj.get("fallbackDomain").and_then(Value::as_str) {
                fallback = normalise_domain(v);
            }
            if let Some(v) = obj.get("allowExternalFallback").and_then(Value::as_bool) {
                allow_external = v;
            }
            if let Some(v) = obj.get("customDomainCname").and_then(Value::as_str) {
                cname = normalise_host(v);
            }
            if obj.contains_key("customDomainEdgeIpv4") {
                edge4 = string_list(obj.get("customDomainEdgeIpv4"));
            }
            if obj.contains_key("customDomainEdgeIpv6") {
                edge6 = string_list(obj.get("customDomainEdgeIpv6"));
            }
            if let Some(v) = obj.get("appDomain").and_then(Value::as_str) {
                let raw = normalise_domain(v);
                app_domain = if hostname_re_ok(&raw) {
                    Some(raw)
                } else {
                    None
                };
            }
            if let Some(hosts) = obj.get("platformHosts").and_then(Value::as_object) {
                for (k, v) in hosts {
                    if let Some(s) = v.as_str() {
                        stored_hosts.push((k.clone(), normalise_host(s)));
                    }
                }
            }
        }
        // normalise()
        let mut bases: Vec<String> = Vec::new();
        for d in base_domains {
            if !d.is_empty() && hostname_re_ok(&d) && !bases.contains(&d) {
                bases.push(d);
            }
        }
        if !primary.is_empty() && !bases.contains(&primary) {
            bases.insert(0, primary.clone());
        }
        if allow_external
            && hostname_re_ok(&fallback)
            && !fallback.is_empty()
            && !bases.contains(&fallback)
        {
            bases.push(fallback);
        }
        // Empty primary stays empty (fail-closed): derived
        // hosts/CNAME are empty unless explicitly configured.
        let primary_or_default = primary.clone();
        if cname.is_empty() || !hostname_re_ok(&cname) {
            cname = if primary_or_default.is_empty() {
                String::new()
            } else {
                format!("cname.{primary_or_default}")
            };
        }
        // derivePlatformHosts + stored overrides (valid hosts only)
        let app_base = app_domain.as_deref().unwrap_or(&primary_or_default);
        let sub = |label: &str, base: &str| {
            if base.is_empty() {
                String::new()
            } else {
                format!("{label}.{base}")
            }
        };
        let derived: [(&str, String); 4] = [
            ("landing", sub("www", &primary_or_default)),
            ("platformAdmin", sub("console", app_base)),
            ("platformApi", sub("api", app_base)),
            ("webhooks", sub("api", app_base)),
        ];
        let mut platform_hosts: Vec<String> = Vec::new();
        for (key, fallback_host) in derived {
            let stored_host = stored_hosts
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone())
                .filter(|h| !h.is_empty() && hostname_re_ok(h));
            platform_hosts.push(stored_host.unwrap_or(fallback_host));
        }
        Self {
            primary_domain: primary,
            base_domains: bases,
            custom_domain_cname: cname,
            edge_ipv4: normalise_edge_ips(&edge4, 4),
            edge_ipv6: normalise_edge_ips(&edge6, 6),
            platform_hosts,
        }
    }

    /// Node resolveHost kind: "platform" | "tenant:{slug}" |
    /// "custom" | "unknown".
    pub fn resolve_kind(&self, raw_host: &str) -> String {
        let host = normalise_host(raw_host);
        if self.platform_hosts.contains(&host) {
            return "platform".to_string();
        }
        // Legacy console alias: saas.{app} alongside the
        // configured console.{app} platform host.
        if let Some(app) = host.strip_prefix("saas.")
            && self
                .platform_hosts
                .iter()
                .any(|h| h == &format!("console.{app}"))
        {
            return "platform".to_string();
        }
        for base in &self.base_domains {
            if host == *base {
                return "platform".to_string();
            }
            if let Some(slug) = host.strip_suffix(&format!(".{base}")) {
                if slug.is_empty() || slug.contains('.') || RESERVED_SLUGS.contains(&slug) {
                    return "unknown".to_string();
                }
                return format!("tenant:{slug}");
            }
        }
        if host == self.custom_domain_cname {
            return "platform".to_string();
        }
        "custom".to_string()
    }
}

/// DNS instructions (DomainsService.dnsInstructions). The TXT value
/// is the verification token: Node-exact wire shape, never logged.
pub fn dns_instructions(
    config: &DomainConfig,
    host: &str,
    token: Option<&str>,
    is_apex: bool,
) -> Value {
    let txt = serde_json::json!({
        "name": format!("_ecomate-verify.{host}"),
        "value": token.unwrap_or_default(),
    });
    if is_apex {
        let a: Vec<Value> = config
            .edge_ipv4
            .iter()
            .map(|v| serde_json::json!({"name": host, "value": v}))
            .collect();
        let aaaa: Vec<Value> = config
            .edge_ipv6
            .iter()
            .map(|v| serde_json::json!({"name": host, "value": v}))
            .collect();
        let mut records: Vec<Value> = a
            .iter()
            .map(|r| serde_json::json!({"type": "A", "name": r["name"], "value": r["value"]}))
            .collect();
        records.extend(
            aaaa.iter().map(
                |r| serde_json::json!({"type": "AAAA", "name": r["name"], "value": r["value"]}),
            ),
        );
        records
            .push(serde_json::json!({"type": "TXT", "name": txt["name"], "value": txt["value"]}));
        serde_json::json!({
            "mode": "apex", "records": records, "cname": null,
            "a": a, "aaaa": aaaa, "txt": txt,
            "edgeConfigured": !config.edge_ipv4.is_empty() || !config.edge_ipv6.is_empty(),
        })
    } else {
        let cname = serde_json::json!({"name": host, "value": config.custom_domain_cname});
        serde_json::json!({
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
#[allow(clippy::unwrap_used)]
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
            normalise_host("HTTPS://Shop.Example.com:443/x."),
            "shop.example.com"
        );
    }

    #[test]
    fn resolve_kinds() {
        let cfg = DomainConfig {
            primary_domain: "primary.example".into(),
            base_domains: vec!["primary.example".into()],
            custom_domain_cname: "cname.primary.example".into(),
            edge_ipv4: vec![],
            edge_ipv6: vec![],
            platform_hosts: vec!["www.primary.example".into()],
        };
        assert_eq!(cfg.resolve_kind("shop.primary.example"), "tenant:shop");
        assert_eq!(cfg.resolve_kind("www.primary.example"), "platform");
        assert_eq!(cfg.resolve_kind("api.primary.example"), "unknown");
        assert_eq!(cfg.resolve_kind("shop.example.com"), "custom");
        // Node order: base-domain slug check (cname reserved) wins
        // over the customDomainCname platform check.
        assert_eq!(cfg.resolve_kind("cname.primary.example"), "unknown");
    }

    #[test]
    fn hmac_vector() {
        assert_eq!(
            hmac_sha256_hex("key", "The quick brown fox jumps over the lazy dog"),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
    }
}
