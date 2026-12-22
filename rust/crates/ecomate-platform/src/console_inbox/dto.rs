//! Console-inbox pure rules (Node console-inbox.controller.ts +
//! console-inbox.service.ts, main 69d487c): role matrix differs
//! from the platform default — conversation/tag/reply writes are
//! SUPERADMIN+SUPPORT (BILLING reads, never replies), channel
//! connect/disconnect + website toggle SUPERADMIN only.

/// Conversation/tag/saved-reply writes (Node WRITE_ROLES local).
pub const INBOX_WRITE_ROLES: [&str; 2] = ["SUPERADMIN", "SUPPORT"];

/// Channel admin (Node CHANNEL_ADMIN_ROLES).
pub const CHANNEL_ADMIN_ROLES: [&str; 1] = ["SUPERADMIN"];

pub const SYSTEM_TENANT_SLUG: &str = "ecomate-support";
pub const SYSTEM_TENANT_NAME: &str = "EcoMate Support";

/// System tenant owner email (env PLATFORM_ADMIN_EMAIL, Node
/// systemTenantOwnerEmail).
pub fn system_tenant_owner_email() -> String {
    std::env::var("PLATFORM_ADMIN_EMAIL")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "support@ecomate.bd".to_string())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn roles() {
        // BILLING must never reply to a customer (Node matrix).
        assert!(!INBOX_WRITE_ROLES.contains(&"BILLING"));
        assert!(INBOX_WRITE_ROLES.contains(&"SUPPORT"));
        assert_eq!(CHANNEL_ADMIN_ROLES, ["SUPERADMIN"]);
        assert_eq!(SYSTEM_TENANT_SLUG, "ecomate-support");
    }
}

/// Public live-chat abuse bounds (Node PUBLIC_LIMITS, per IP
/// sliding window): (limit, window_ms) per action.
pub fn public_limit(action: &str) -> (usize, u64) {
    match action {
        "status" => (120, 60_000),
        "start" => (10, 10 * 60_000),
        "profile" => (30, 60_000),
        "readMessages" => (240, 60_000),
        _ => (60, 60_000), // postMessage
    }
}

pub const PUBLIC_RATE_MESSAGE: &str =
    "Too many live-chat requests from this address. Please try again later.";

/// Sliding-window limiter, in-process (Node RedisRateLimitService
/// in-memory fallback posture; Redis seam absent in PlatformState
/// — named gap, limits/messages exact, same pattern as
/// internal::validate::rate_assert).
pub fn rate_assert(
    key: &str,
    limit: usize,
    window_ms: u64,
    message: &str,
) -> Result<(), crate::error::ApiError> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static BUCKETS: Mutex<Option<HashMap<String, Vec<Instant>>>> = Mutex::new(None);
    let now = Instant::now();
    let window = Duration::from_millis(window_ms);
    let mut guard = BUCKETS.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() > 10_000 {
        map.retain(|_, v| v.iter().any(|t| now.duration_since(*t) < window));
    }
    let hits = map.entry(key.to_string()).or_default();
    hits.retain(|t| now.duration_since(*t) < window);
    if hits.len() >= limit {
        return Err(crate::error::ApiError(ecomate_core::error::HttpError::new(
            429,
            message.to_string(),
        )));
    }
    hits.push(now);
    Ok(())
}

/// Trusted-proxy client IP (Node common/client-ip.ts
/// resolveClientIp): walk [peer, ...XFF right-to-left] while the
/// current hop is trusted (loopback/link-local/unique-local +
/// TRUSTED_PROXIES CIDRs); first untrusted hop is the client. A
/// public direct peer's XFF is ignored (never spoofable).
pub fn client_ip(peer: Option<std::net::IpAddr>, forwarded_for: Option<&str>) -> String {
    use std::net::IpAddr;
    let Some(peer) = peer else {
        return "unknown".to_string();
    };
    let peer = normalize_ip(peer);
    let mut chain: Vec<IpAddr> = vec![peer];
    if let Some(xff) = forwarded_for {
        let entries: Vec<IpAddr> = xff
            .split(',')
            .filter_map(|e| e.trim().parse::<IpAddr>().ok())
            .map(normalize_ip)
            .collect();
        // Invalid entries break the walk in Node (return current
        // hop); approximating by dropping them only matters when a
        // trusted proxy appended after garbage — keep Node shape:
        // if any entry is invalid, ignore XFF entirely.
        let raw_count = xff.split(',').filter(|e| !e.trim().is_empty()).count();
        if entries.len() == raw_count {
            chain.extend(entries.into_iter().rev());
        }
    }
    for ip in &chain[..chain.len() - 1] {
        if !is_trusted_proxy(*ip) {
            return ip.to_string();
        }
    }
    chain[chain.len() - 1].to_string()
}

fn normalize_ip(ip: std::net::IpAddr) -> std::net::IpAddr {
    match ip {
        std::net::IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => std::net::IpAddr::V4(v4),
            None => ip,
        },
        v4 => v4,
    }
}

fn ip_in_cidr(ip: std::net::IpAddr, base: std::net::IpAddr, prefix: u32) -> bool {
    let (a, b, bits) = match (ip, base) {
        (std::net::IpAddr::V4(x), std::net::IpAddr::V4(y)) => {
            (u128::from(u32::from(x)), u128::from(u32::from(y)), 32)
        }
        (std::net::IpAddr::V6(x), std::net::IpAddr::V6(y)) => (u128::from(x), u128::from(y), 128),
        _ => return false,
    };
    if prefix > bits {
        return false;
    }
    if prefix == 0 {
        return true;
    }
    let shift = bits - prefix;
    (a >> shift) == (b >> shift)
}

fn is_trusted_proxy(ip: std::net::IpAddr) -> bool {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    let defaults: [(IpAddr, u32); 6] = [
        (IpAddr::V4(Ipv4Addr::new(127, 0, 0, 0)), 8),
        (IpAddr::V6(Ipv6Addr::LOCALHOST), 128),
        (IpAddr::V4(Ipv4Addr::new(169, 254, 0, 0)), 16),
        (IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 0)), 10),
        (IpAddr::V4(Ipv4Addr::new(10, 0, 0, 0)), 8),
        (IpAddr::V4(Ipv4Addr::new(172, 16, 0, 0)), 12),
    ];
    // 192.168.0.0/16 + fc00::/7 checked separately (array above
    // holds the first six; keep the full Node default set).
    if defaults.iter().any(|(b, p)| ip_in_cidr(ip, *b, *p))
        || ip_in_cidr(ip, IpAddr::V4(Ipv4Addr::new(192, 168, 0, 0)), 16)
        || ip_in_cidr(
            ip,
            IpAddr::V6(Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 0)),
            7,
        )
    {
        return true;
    }
    // TRUSTED_PROXIES extra CIDRs/IPs (Node trustedProxyRanges;
    // trust-everything /0 entries refused there at boot — here
    // they are ignored, never honoured).
    let Ok(extra) = std::env::var("TRUSTED_PROXIES") else {
        return false;
    };
    extra
        .split(',')
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .any(|entry| {
            let (base, prefix) = match entry.split_once('/') {
                Some((b, p)) => (b, p.parse::<u32>().ok()),
                None => (entry, None),
            };
            let Ok(base_ip) = base.parse::<IpAddr>() else {
                return false;
            };
            let bits = if base_ip.is_ipv4() { 32 } else { 128 };
            let prefix = prefix.unwrap_or(bits);
            prefix > 0 && ip_in_cidr(ip, normalize_ip(base_ip), prefix)
        })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod public_tests {
    use super::*;
    use std::net::IpAddr;

    #[test]
    fn limits_match_node() {
        assert_eq!(public_limit("status"), (120, 60_000));
        assert_eq!(public_limit("start"), (10, 600_000));
        assert_eq!(public_limit("profile"), (30, 60_000));
        assert_eq!(public_limit("readMessages"), (240, 60_000));
        assert_eq!(public_limit("postMessage"), (60, 60_000));
    }

    #[test]
    fn client_ip_trusted_walk() {
        let public: IpAddr = "203.0.113.9".parse().unwrap();
        // Public peer: spoofed XFF ignored.
        assert_eq!(client_ip(Some(public), Some("1.2.3.4")), "203.0.113.9");
        // Trusted (docker) peer: rightmost XFF is the client.
        let docker: IpAddr = "172.18.0.5".parse().unwrap();
        assert_eq!(
            client_ip(Some(docker), Some("1.2.3.4, 203.0.113.9")),
            "203.0.113.9"
        );
        assert_eq!(client_ip(Some(docker), None), "172.18.0.5");
        assert_eq!(client_ip(None, Some("1.2.3.4")), "unknown");
    }

    #[test]
    fn rate_window() {
        let key = format!("test-{}", std::process::id());
        assert!(rate_assert(&key, 2, 60_000, PUBLIC_RATE_MESSAGE).is_ok());
        assert!(rate_assert(&key, 2, 60_000, PUBLIC_RATE_MESSAGE).is_ok());
        assert!(rate_assert(&key, 2, 60_000, PUBLIC_RATE_MESSAGE).is_err());
    }
}
