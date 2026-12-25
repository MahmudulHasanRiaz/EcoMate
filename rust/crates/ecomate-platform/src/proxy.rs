//! Tenant-backend internal proxy seam (wave 15 lane B).
//!
//! Node platform-api proxies tenant-media and console-inbox to the
//! tenant backend's service-token internal surface
//! (`TENANT_BACKEND_URL`, default `http://tenant-api:4000/api`;
//! `x-platform-service-token: INTERNAL_SERVICE_SECRET`). The secret
//! is read from env per call (Node parity), sent only to that
//! backend, and never logged or returned.

use std::sync::OnceLock;
use std::time::Duration;

/// Upstream response, status/body verbatim (Node ProxyResult).
pub struct ProxyResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub content_type: Option<String>,
    pub content_disposition: Option<String>,
}

/// Node `apiBase()`: TENANT_BACKEND_URL normalised to end `/api`.
pub fn api_base() -> String {
    api_base_of(std::env::var("TENANT_BACKEND_URL").ok().as_deref())
}

pub fn api_base_of(configured: Option<&str>) -> String {
    let base = configured
        .filter(|v| !v.is_empty())
        .unwrap_or("http://tenant-api:4000/api")
        .trim_end_matches('/');
    if base.ends_with("/api") {
        base.to_string()
    } else {
        format!("{base}/api")
    }
}

/// Internal service secret; `None`/empty = not configured (Node
/// throws 502/503 naming the env var, never a fallback).
pub fn internal_secret() -> Option<String> {
    std::env::var("INTERNAL_SERVICE_SECRET")
        .ok()
        .filter(|v| !v.is_empty())
}

/// JS `encodeURIComponent` for one path segment / query value.
pub fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(reqwest::Client::new)
}

/// Forward one request. `body` is raw JSON bytes when present.
/// Err = transport error text (Node BadGateway message input;
/// contains no secret — reqwest errors carry the URL only).
pub async fn forward(
    method: &str,
    url: &str,
    headers: &[(&str, String)],
    body: Option<Vec<u8>>,
    timeout: Duration,
) -> Result<ProxyResponse, String> {
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut req = client().request(method, url).timeout(timeout);
    for (name, value) in headers {
        req = req.header(*name, value);
    }
    if let Some(bytes) = body {
        req = req.header("content-type", "application/json").body(bytes);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let header = |name: &str| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    let content_type = header("content-type");
    let content_disposition = header("content-disposition");
    let body = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
    Ok(ProxyResponse {
        status,
        body,
        content_type,
        content_disposition,
    })
}

/// Best-effort entitlement refresh push (Node
/// TenantRefreshService.pushRefresh / UsageService.pushRefresh):
/// POST {apiBase}/entitlements/refresh with the internal secret.
/// Returns the Node envelope `{ok, error?, status?}` — a failed
/// push never rolls back the saved write; the 60s registry poll
/// is the fallback. Secret is read from env, never returned.
pub async fn push_entitlement_refresh() -> serde_json::Value {
    use serde_json::json;
    let Some(secret) = internal_secret() else {
        return json!({
            "ok": false,
            "error": "INTERNAL_SERVICE_SECRET is not configured; the tenant will pick up the change on its next registry poll",
        });
    };
    let url = format!("{}/entitlements/refresh", api_base());
    match forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        None,
        Duration::from_millis(5_000),
    )
    .await
    {
        Ok(r) if (200..300).contains(&r.status) => {
            let status: serde_json::Value =
                serde_json::from_slice(&r.body).unwrap_or(serde_json::Value::Null);
            json!({ "ok": true, "status": status })
        }
        Ok(r) => json!({
            "ok": false,
            "error": format!("Tenant refresh HTTP {}", r.status),
        }),
        Err(e) => {
            tracing::warn!(error = %e, "entitlement refresh push failed");
            json!({ "ok": false, "error": e })
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn api_base_normalises() {
        assert_eq!(api_base_of(None), "http://tenant-api:4000/api");
        assert_eq!(api_base_of(Some("http://t:4000")), "http://t:4000/api");
        assert_eq!(api_base_of(Some("http://t:4000/api/")), "http://t:4000/api");
        assert_eq!(api_base_of(Some("")), "http://tenant-api:4000/api");
    }

    #[test]
    fn encode_component_js() {
        assert_eq!(encode_component("a b/c?d"), "a%20b%2Fc%3Fd");
        assert_eq!(encode_component("abc-_.!~*'()"), "abc-_.!~*'()");
        assert_eq!(encode_component("é"), "%C3%A9");
    }
}
