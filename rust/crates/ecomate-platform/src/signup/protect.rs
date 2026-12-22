//! Signup abuse guards (Node SignupRateLimitService +
//! CaptchaService). Rate limiting is an in-process sliding
//! window — Node's Redis limiter has the same in-memory
//! fallback; the shared-Redis leg is the named gap (per-replica
//! budgets until a cache seam lands in PlatformState).
//! Captcha is a real Turnstile siteverify call.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn windows() -> &'static Mutex<HashMap<String, Vec<Instant>>> {
    static WINDOWS: std::sync::OnceLock<Mutex<HashMap<String, Vec<Instant>>>> =
        std::sync::OnceLock::new();
    WINDOWS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Sliding-window consume: true when under the limit (the hit
/// is recorded either way Node's limiter records it: only when
/// allowed — a rejected hit does not extend the window).
pub fn consume(key: &str, limit: usize, window: Duration) -> bool {
    let now = Instant::now();
    let Ok(mut map) = windows().lock() else {
        return true;
    };
    // Opportunistic sweep so keys cannot grow unbounded.
    if map.len() > 10_000 {
        map.retain(|_, hits| hits.iter().any(|t| now.duration_since(*t) < window));
    }
    let hits = map.entry(key.to_string()).or_default();
    hits.retain(|t| now.duration_since(*t) < window);
    if hits.len() >= limit {
        return false;
    }
    hits.push(now);
    true
}

/// Node rateLimit.assert: 429 with the signup message.
pub fn assert_limit(key: &str, limit: usize, window_ms: u64) -> Result<(), ApiError> {
    if consume(key, limit, Duration::from_millis(window_ms)) {
        Ok(())
    } else {
        Err(ApiError(HttpError::new(
            429,
            "Too many signup attempts. Please try again later.",
        )))
    }
}

/// Honeypot: bots fill the hidden website field.
pub fn assert_honeypot(value: Option<&str>) -> Result<(), ApiError> {
    if value.is_some_and(|v| !v.trim().is_empty()) {
        return Err(ApiError(HttpError::bad_request(
            "Signup could not be completed",
        )));
    }
    Ok(())
}

/// Turnstile verification (Node CaptchaService.verify +
/// SignupService.assertCaptcha messages). No secret: dev/test
/// usable, production fails closed with captcha_not_configured.
pub async fn assert_captcha(token: Option<&str>, ip: Option<&str>) -> Result<(), ApiError> {
    let secret = std::env::var("TURNSTILE_SECRET_KEY")
        .ok()
        .filter(|v| !v.is_empty());
    let Some(secret) = secret else {
        if std::env::var("NODE_ENV").as_deref() != Ok("production") {
            return Ok(());
        }
        // Node body also carries code=captcha_not_configured;
        // HttpError cannot carry extra fields (named gap).
        return Err(ApiError(HttpError::new(
            503,
            "Human verification is not configured on this server.",
        )));
    };
    let failed = || {
        ApiError(HttpError::bad_request(
            "Human verification failed. Please complete the challenge and try again.",
        ))
    };
    let Some(token) = token.filter(|t| !t.is_empty()) else {
        return Err(failed());
    };
    let url = std::env::var("TURNSTILE_VERIFY_URL")
        .unwrap_or_else(|_| "https://challenges.cloudflare.com/turnstile/v0/siteverify".into());
    let mut form = format!(
        "secret={}&response={}",
        url_encode(&secret),
        url_encode(token)
    );
    if let Some(ip) = ip {
        form.push_str(&format!("&remoteip={}", url_encode(ip)));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(5_000))
        .build()
        .map_err(|_| failed())?;
    let response = client
        .post(&url)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await
        .map_err(|_| failed())?;
    if !response.status().is_success() {
        return Err(failed());
    }
    let data: serde_json::Value = response.json().await.map_err(|_| failed())?;
    if data.get("success").and_then(serde_json::Value::as_bool) == Some(true) {
        Ok(())
    } else {
        Err(failed())
    }
}

/// application/x-www-form-urlencoded component encoding.
fn url_encode(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
