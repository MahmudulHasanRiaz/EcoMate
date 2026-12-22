//! Cache-busting DNS lookups + HTTP probe (Node
//! domains/dns-lookup.service.ts + domain-probe.service.ts).
//! Minimal DNS wire client over UDP: public resolvers first
//! (CUSTOM_DOMAIN_DNS_SERVERS, default 1.1.1.1/8.8.8.8), negative
//! answers escalate to the zone's authoritative nameservers.
//! TXT values are never logged (they carry the verification token).

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use tokio::net::UdpSocket;

use super::config::{hmac_sha256_hex, is_public_edge_ip};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DnsClass {
    Found,
    NotFound,
    ResolverError,
}

impl DnsClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Found => "found",
            Self::NotFound => "not-found",
            Self::ResolverError => "resolver-error",
        }
    }
}

#[derive(Debug, Clone)]
pub struct DnsResult {
    pub values: Vec<String>,
    pub class: DnsClass,
    pub source: String,
}

const QTYPE_A: u16 = 1;
const QTYPE_NS: u16 = 2;
const QTYPE_CNAME: u16 = 5;
const QTYPE_SOA: u16 = 6;
const QTYPE_TXT: u16 = 16;
const QTYPE_AAAA: u16 = 28;

fn public_servers() -> Vec<IpAddr> {
    let raw = std::env::var("CUSTOM_DOMAIN_DNS_SERVERS").unwrap_or_default();
    let parsed: Vec<IpAddr> = raw
        .split(',')
        .filter_map(|s| s.trim().parse::<IpAddr>().ok())
        .collect();
    if parsed.is_empty() {
        vec![IpAddr::from([1, 1, 1, 1]), IpAddr::from([8, 8, 8, 8])]
    } else {
        parsed
    }
}

fn encode_name(name: &str, out: &mut Vec<u8>) {
    for label in name.trim_end_matches('.').split('.') {
        out.push(label.len().min(63) as u8);
        out.extend_from_slice(label.as_bytes());
    }
    out.push(0);
}

/// Read a (possibly compressed) DNS name at `offset`; returns the
/// name and the offset just past it in the original stream.
fn read_name(msg: &[u8], mut offset: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let mut jumped = false;
    let mut next = offset;
    for _ in 0..128 {
        let len = *msg.get(offset)? as usize;
        if len == 0 {
            if !jumped {
                next = offset + 1;
            }
            return Some((labels.join("."), next));
        }
        if len & 0xC0 == 0xC0 {
            let b2 = *msg.get(offset + 1)? as usize;
            if !jumped {
                next = offset + 2;
                jumped = true;
            }
            offset = ((len & 0x3F) << 8) | b2;
            continue;
        }
        if len > 63 {
            return None;
        }
        let start = offset + 1;
        let end = start + len;
        labels.push(String::from_utf8_lossy(msg.get(start..end)?).into_owned());
        offset = end;
    }
    None
}

enum QueryOutcome {
    Values(Vec<String>),
    NotFound,
    Error,
}

/// One DNS query to one server (2s timeout, Node resolver parity).
async fn query_one(server: IpAddr, name: &str, qtype: u16) -> QueryOutcome {
    let bind: SocketAddr = if server.is_ipv6() {
        "[::]:0"
            .parse()
            .unwrap_or_else(|_| SocketAddr::from(([0, 0, 0, 0], 0)))
    } else {
        SocketAddr::from(([0, 0, 0, 0], 0))
    };
    let Ok(socket) = UdpSocket::bind(bind).await else {
        return QueryOutcome::Error;
    };
    if socket.connect(SocketAddr::new(server, 53)).await.is_err() {
        return QueryOutcome::Error;
    }
    let id: u16 = (uuid::Uuid::new_v4().as_u128() & 0xFFFF) as u16;
    let mut packet = Vec::with_capacity(64);
    packet.extend_from_slice(&id.to_be_bytes());
    packet.extend_from_slice(&0x0100u16.to_be_bytes()); // RD
    packet.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT
    packet.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
    encode_name(name, &mut packet);
    packet.extend_from_slice(&qtype.to_be_bytes());
    packet.extend_from_slice(&1u16.to_be_bytes()); // IN
    if socket.send(&packet).await.is_err() {
        return QueryOutcome::Error;
    }
    let mut buf = vec![0u8; 4096];
    let received = tokio::time::timeout(Duration::from_millis(2000), socket.recv(&mut buf)).await;
    let Ok(Ok(len)) = received else {
        return QueryOutcome::Error;
    };
    let msg = &buf[..len];
    if msg.len() < 12 || u16::from_be_bytes([msg[0], msg[1]]) != id {
        return QueryOutcome::Error;
    }
    let rcode = msg[3] & 0x0F;
    if rcode == 3 {
        return QueryOutcome::NotFound; // NXDOMAIN
    }
    if rcode != 0 {
        return QueryOutcome::Error;
    }
    let qd = u16::from_be_bytes([msg[4], msg[5]]) as usize;
    let an = u16::from_be_bytes([msg[6], msg[7]]) as usize;
    let mut offset = 12usize;
    for _ in 0..qd {
        let Some((_, next)) = read_name(msg, offset) else {
            return QueryOutcome::Error;
        };
        offset = next + 4;
    }
    let mut values: Vec<String> = Vec::new();
    for _ in 0..an {
        let Some((_, next)) = read_name(msg, offset) else {
            break;
        };
        offset = next;
        if offset + 10 > msg.len() {
            break;
        }
        let rtype = u16::from_be_bytes([msg[offset], msg[offset + 1]]);
        let rdlen = u16::from_be_bytes([msg[offset + 8], msg[offset + 9]]) as usize;
        let rdata = offset + 10;
        if rdata + rdlen > msg.len() {
            break;
        }
        if rtype == qtype {
            match qtype {
                QTYPE_A if rdlen == 4 => {
                    values.push(format!(
                        "{}.{}.{}.{}",
                        msg[rdata],
                        msg[rdata + 1],
                        msg[rdata + 2],
                        msg[rdata + 3]
                    ));
                }
                QTYPE_AAAA if rdlen == 16 => {
                    let mut octets = [0u8; 16];
                    octets.copy_from_slice(&msg[rdata..rdata + 16]);
                    values.push(IpAddr::from(octets).to_string());
                }
                QTYPE_CNAME | QTYPE_NS => {
                    if let Some((target, _)) = read_name(msg, rdata) {
                        values.push(target);
                    }
                }
                QTYPE_SOA => {
                    if let Some((mname, _)) = read_name(msg, rdata) {
                        values.push(mname);
                    }
                }
                QTYPE_TXT => {
                    let mut text = String::new();
                    let mut p = rdata;
                    while p < rdata + rdlen {
                        let chunk_len = msg[p] as usize;
                        p += 1;
                        if p + chunk_len > rdata + rdlen {
                            break;
                        }
                        text.push_str(&String::from_utf8_lossy(&msg[p..p + chunk_len]));
                        p += chunk_len;
                    }
                    values.push(text);
                }
                _ => {}
            }
        }
        offset = rdata + rdlen;
    }
    if values.is_empty() {
        QueryOutcome::NotFound // NODATA: definitive from this server
    } else {
        QueryOutcome::Values(values)
    }
}

async fn public_query(name: &str, qtype: u16) -> (Vec<String>, DnsClass) {
    // Node: 2 attempts, retry only on resolver errors, 250ms backoff.
    let mut last = DnsClass::ResolverError;
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        for server in public_servers() {
            match query_one(server, name, qtype).await {
                QueryOutcome::Values(values) => return (values, DnsClass::Found),
                QueryOutcome::NotFound => return (Vec::new(), DnsClass::NotFound),
                QueryOutcome::Error => last = DnsClass::ResolverError,
            }
        }
    }
    (Vec::new(), last)
}

fn parent_zone(host: &str) -> Option<String> {
    let dot = host.find('.')?;
    if dot == host.len() - 1 {
        return None;
    }
    Some(host[dot + 1..].to_string())
}

async fn discover_nameservers(name: &str) -> Vec<String> {
    let mut zone = Some(name.to_string());
    for _ in 0..3 {
        let Some(current) = zone.clone() else { break };
        let (values, class) = public_query(&current, QTYPE_NS).await;
        if class == DnsClass::Found {
            let cleaned: Vec<String> = values
                .iter()
                .map(|n| n.trim_end_matches('.').to_string())
                .filter(|n| !n.is_empty())
                .collect();
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
        zone = parent_zone(&current);
    }
    Vec::new()
}

async fn authoritative_query(name: &str, qtype: u16) -> DnsResult {
    let nameservers = discover_nameservers(name).await;
    if nameservers.is_empty() {
        return DnsResult {
            values: Vec::new(),
            class: DnsClass::ResolverError,
            source: "authoritative-unreachable".to_string(),
        };
    }
    for ns in nameservers.iter().take(2) {
        let (mut addresses, _) = public_query(ns, QTYPE_A).await;
        if addresses.is_empty() {
            let (v6, _) = public_query(ns, QTYPE_AAAA).await;
            addresses = v6;
        }
        for address in addresses.iter().filter_map(|a| a.parse::<IpAddr>().ok()) {
            match query_one(address, name, qtype).await {
                QueryOutcome::Values(values) => {
                    return DnsResult {
                        values,
                        class: DnsClass::Found,
                        source: format!("authoritative:{ns}"),
                    };
                }
                QueryOutcome::NotFound => {
                    return DnsResult {
                        values: Vec::new(),
                        class: DnsClass::NotFound,
                        source: format!("authoritative:{ns}"),
                    };
                }
                QueryOutcome::Error => {}
            }
        }
    }
    DnsResult {
        values: Vec::new(),
        class: DnsClass::ResolverError,
        source: "authoritative-unreachable".to_string(),
    }
}

/// Node DnsLookupService.lookup cascade.
pub async fn lookup(name: &str, qtype: u16) -> DnsResult {
    let (values, class) = public_query(name, qtype).await;
    if class == DnsClass::Found {
        return DnsResult {
            values,
            class,
            source: "public-resolver".to_string(),
        };
    }
    let authoritative = authoritative_query(name, qtype).await;
    match authoritative.class {
        DnsClass::Found | DnsClass::NotFound => authoritative,
        DnsClass::ResolverError => DnsResult {
            values: Vec::new(),
            class: DnsClass::ResolverError,
            source: authoritative.source,
        },
    }
}

pub async fn lookup_txt(name: &str) -> DnsResult {
    lookup(name, QTYPE_TXT).await
}
pub async fn lookup_cname(name: &str) -> DnsResult {
    lookup(name, QTYPE_CNAME).await
}
pub async fn lookup_a(name: &str) -> DnsResult {
    lookup(name, QTYPE_A).await
}
pub async fn lookup_aaaa(name: &str) -> DnsResult {
    lookup(name, QTYPE_AAAA).await
}

/// Zone-apex detection: SOA at the host; None on resolver error.
pub async fn is_zone_apex(name: &str) -> Option<bool> {
    match lookup(name, QTYPE_SOA).await.class {
        DnsClass::Found => Some(true),
        DnsClass::NotFound => Some(false),
        DnsClass::ResolverError => None,
    }
}

/// HTTP-probe traffic proof (Node DomainProbeService.probe):
/// direct to a resolved public IP with the tenant Host header,
/// HMAC signature over host+nonce. HTTPS leg uses reqwest with
/// SNI = host via resolve override; certificate validity is not
/// the proof (Node rejectUnauthorized: false) — reqwest cannot
/// skip verification per-request without a custom client, so a
/// danger-accept client is built for this probe only.
pub async fn probe(host: &str) -> bool {
    let secret = std::env::var("INTERNAL_SERVICE_SECRET")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("TLS_ASK_TOKEN")
                .ok()
                .filter(|v| !v.is_empty())
        });
    let Some(secret) = secret else {
        return false;
    };
    let (a, aaaa) = tokio::join!(lookup_a(host), lookup_aaaa(host));
    let ips: Vec<String> = a
        .values
        .iter()
        .filter(|ip| is_public_edge_ip(ip, 4))
        .chain(aaaa.values.iter().filter(|ip| is_public_edge_ip(ip, 6)))
        .take(2)
        .cloned()
        .collect();
    if ips.is_empty() {
        return false;
    }
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let expected = hmac_sha256_hex(&secret, &format!("ecomate-domain-probe:{host}:{nonce}"));
    let path = format!("/.well-known/ecomate-domain-probe?nonce={nonce}");
    for ip in &ips {
        for secure in [false, true] {
            if probe_one(ip, host, &path, secure, &nonce, &expected).await {
                return true;
            }
        }
    }
    false
}

async fn probe_one(
    ip: &str,
    host: &str,
    path: &str,
    secure: bool,
    nonce: &str,
    expected: &str,
) -> bool {
    let Ok(addr) = ip.parse::<IpAddr>() else {
        return false;
    };
    let port = if secure { 443 } else { 80 };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(4000))
        .redirect(reqwest::redirect::Policy::none())
        .danger_accept_invalid_certs(true)
        .resolve(host, SocketAddr::new(addr, port))
        .build();
    let Ok(client) = client else {
        return false;
    };
    let scheme = if secure { "https" } else { "http" };
    let response = client
        .get(format!("{scheme}://{host}:{port}{path}"))
        .header("user-agent", "EcoMate-Domain-Probe")
        .send()
        .await;
    let Ok(response) = response else {
        return false;
    };
    if response.status().as_u16() != 200 {
        return false;
    }
    let Ok(body) = response.text().await else {
        return false;
    };
    if body.len() > 4096 {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&body) else {
        return false;
    };
    if parsed.get("host").and_then(|v| v.as_str()) != Some(host)
        || parsed.get("nonce").and_then(|v| v.as_str()) != Some(nonce)
    {
        return false;
    }
    let Some(signature) = parsed.get("signature").and_then(|v| v.as_str()) else {
        return false;
    };
    // Constant-time compare (Node timingSafeEqual).
    let (a, b) = (signature.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn name_codec() {
        let mut packet = vec![0u8; 12];
        encode_name("shop.example.com", &mut packet);
        let (name, next) = read_name(&packet, 12).unwrap();
        assert_eq!(name, "shop.example.com");
        assert_eq!(next, packet.len());
        // Compression pointer back to offset 12.
        packet.extend_from_slice(&[0xC0, 12]);
        let (name, _) = read_name(&packet, packet.len() - 2).unwrap();
        assert_eq!(name, "shop.example.com");
    }

    #[test]
    fn parent_zones() {
        assert_eq!(parent_zone("a.b.com").unwrap(), "b.com");
        assert!(parent_zone("com").is_none());
    }
}
