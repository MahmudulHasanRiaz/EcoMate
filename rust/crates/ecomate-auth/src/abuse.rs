//! Abuse layers 2+3 (AUTH-DESIGN §5): per-IP sign-in/MFA buckets and
//! BA per-path rate limits. In-memory per process, replicating Node
//! semantics today (Redis move = separate approved decision).

use std::collections::HashMap;
use std::sync::Mutex;

/// Sliding failure bucket: `max` failures inside `window_secs` blocks
/// for `block_secs` (sign-in: 10/60s → 15min; MFA attempts: 10/600s).
#[derive(Default)]
pub struct IpBucket {
    inner: Mutex<HashMap<String, Vec<i64>>>,
    blocked: Mutex<HashMap<String, i64>>,
}

impl IpBucket {
    /// New empty bucket.
    pub fn new() -> Self {
        Self::default()
    }

    /// Blocked until (unix secs) if currently blocked.
    pub fn blocked_until(&self, ip: &str, now: i64) -> Option<i64> {
        let blocked = self.blocked.lock().ok()?;
        blocked.get(ip).copied().filter(|until| *until > now)
    }

    /// Record one failure/attempt; returns true when this record trips
    /// the block.
    pub fn record(&self, ip: &str, now: i64, max: u32, window_secs: i64, block_secs: i64) -> bool {
        let Ok(mut inner) = self.inner.lock() else {
            return false;
        };
        let hits = inner.entry(ip.to_string()).or_default();
        hits.retain(|t| now - t < window_secs);
        hits.push(now);
        if hits.len() as u32 >= max {
            hits.clear();
            if let Ok(mut blocked) = self.blocked.lock() {
                blocked.insert(ip.to_string(), now + block_secs);
            }
            return true;
        }
        false
    }

    /// Clear failures after success.
    pub fn clear(&self, ip: &str) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.remove(ip);
        }
    }
}

/// BA rateLimit customRules (per 60s, per IP+path) from auth-options.
pub fn rate_limit_for(path: &str) -> u32 {
    match path {
        "/sign-up/email" => 10,
        "/request-password-reset"
        | "/email-otp/request-password-reset"
        | "/email-otp/send-verification-otp" => 3,
        "/send-verification-email" => 3,
        "/phone-number/send-otp" => 3,
        "/phone-number/verify" => 10,
        "/sign-in/email-otp" => 100,
        "/email-otp/reset-password" => 10,
        "/sign-in/social" => 100,
        "/social/landing"
        | "/social/consume"
        | "/social/app-exchange"
        | "/impersonation/consume" => 20,
        "/get-session" => 600,
        "/organization/list" | "/organization/get-full-organization" => 600,
        _ => 100,
    }
}

/// (window_secs, max) for a path: two-factor plugin rule is
/// 3 per 10 s on `/two-factor/*`; everything else 60 s customRules.
pub fn rate_window_for(path: &str) -> (i64, u32) {
    if path.starts_with("/two-factor/") {
        (10, 3)
    } else {
        (60, rate_limit_for(path))
    }
}

/// Fixed-window per IP+path counter (BA default storage semantics).
#[derive(Default)]
pub struct RateLimiter {
    inner: Mutex<HashMap<(String, String), (i64, u32)>>,
}

impl RateLimiter {
    /// New limiter.
    pub fn new() -> Self {
        Self::default()
    }

    /// Count one request; false when over the path limit this minute.
    pub fn allow(&self, ip: &str, path: &str, now: i64) -> bool {
        let (window_secs, limit) = rate_window_for(path);
        let Ok(mut inner) = self.inner.lock() else {
            return true;
        };
        let window = now / window_secs;
        let entry = inner
            .entry((ip.to_string(), path.to_string()))
            .or_insert((window, 0));
        if entry.0 != window {
            *entry = (window, 0);
        }
        entry.1 += 1;
        entry.1 <= limit
    }
}

/// Pure lockout decision (lockout.ts): next state after one failure.
pub fn lockout_after_failure(
    current_attempts: u32,
    max: u32,
    now: i64,
    lockout_minutes: i64,
) -> (u32, Option<i64>) {
    let attempts = (current_attempts + 1).min(max);
    let until = if attempts >= max {
        Some(now + lockout_minutes * 60)
    } else {
        None
    };
    (attempts, until)
}
