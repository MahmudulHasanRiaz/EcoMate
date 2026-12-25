//! Settings keys, constants and body-validation helpers.
//! Node evidence: apps/platform-api/src/settings (controller, service,
//! dto/*, oauth/shopify/inbox/marketing helpers, settings.drizzle.ts)
//! on main. Secret-bearing rows are selected ONLY through this
//! module's allowlist; secret fields are decrypted in memory and
//! never serialized (public views carry presence flags).

use serde_json::{Map, Value};

use crate::error::ApiError;
use ecomate_core::error::HttpError;

/// Non-secret PlatformSetting keys (Node NON_SECRET_SETTING_KEYS).
pub const NON_SECRET_KEYS: [&str; 11] = [
    "landing",
    "trial_defaults",
    "billing_settings",
    "tax",
    "branding",
    "maintenance",
    "organization_limit",
    "retention_settings",
    "saas_smtp",
    "saas_sms",
    "mfa_policy",
];

/// Secret-bearing keys (Node SECRET_SETTING_KEYS).
pub const SECRET_KEYS: [&str; 7] = [
    "smtp",
    "sms_gateway",
    "oauth",
    "shopify_oauth",
    "inbox_channel_apps",
    "marketing_attribution_apps",
    "ad_tracking",
];

/// True when key is a settings row this module may read/write.
pub fn is_setting_key(key: &str) -> bool {
    NON_SECRET_KEYS.contains(&key) || SECRET_KEYS.contains(&key)
}

/// Secret fields per key as (section, field); section "" = top level.
/// Node store()/read*Stored() field lists, verbatim. ad_tracking is
/// keyed by platform id and handled specially in secret.rs.
pub fn secret_fields(key: &str) -> &'static [(&'static str, &'static str)] {
    match key {
        "smtp" => &[("", "pass")],
        "sms_gateway" => &[("", "apiKey")],
        "oauth" => &[
            ("google", "clientSecret"),
            ("github", "clientSecret"),
            ("facebook", "clientSecret"),
        ],
        "shopify_oauth" => &[("", "clientSecret")],
        "inbox_channel_apps" => &[
            ("meta", "appSecret"),
            ("meta", "verifyToken"),
            ("tiktok", "clientSecret"),
        ],
        "marketing_attribution_apps" => &[
            ("meta", "appSecret"),
            ("google", "clientSecret"),
            ("google", "developerToken"),
            ("tiktok", "appSecret"),
        ],
        _ => &[],
    }
}

pub const OAUTH_PROVIDERS: [&str; 3] = ["google", "github", "facebook"];
pub const SMS_PROVIDERS: [&str; 4] = ["mimsms", "bulksmsbd", "ummahhostbd", "automas"];
/// (platform id, default event name) — Node AD_PLATFORMS.
pub const AD_PLATFORMS: [(&str, &str); 2] = [("meta", "Lead"), ("tiktok", "SubmitForm")];
pub const LEAD_STATUSES: [&str; 7] = [
    "NEW",
    "CONTACTED",
    "QUALIFIED",
    "DEMO_SCHEDULED",
    "WON",
    "LOST",
    "CLOSED",
];
pub const BRANDING_IMAGE_MAX_LENGTH: usize = 300_000;

/// 400 with a Node BadRequestException message.
pub fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message.into()))
}

/// JS string length (UTF-16 code units), as Node .length checks see it.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Stored-value coercions (Node asString/asBoolean/asNumber).
pub fn as_string(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).unwrap_or("")
}
pub fn as_bool(v: Option<&Value>, fallback: bool) -> bool {
    v.and_then(Value::as_bool).unwrap_or(fallback)
}
pub fn as_f64(v: Option<&Value>, fallback: f64) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()).unwrap_or(fallback),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(fallback),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        _ => fallback,
    }
}
pub fn obj(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}
pub fn present(v: Option<&Value>) -> bool {
    !as_string(v).trim().is_empty()
}

/// Body field, JSON null treated as absent (DTO @IsOptional parity;
/// fields where null is meaningful read the raw map instead).
pub fn field<'a>(body: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    body.get(key).filter(|v| !v.is_null())
}

/// Optional string field (@IsString + @MaxLength).
pub fn opt_string(
    body: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<Option<String>, ApiError> {
    match field(body, key) {
        None => Ok(None),
        Some(Value::String(s)) => {
            if js_len(s) > max {
                return Err(bad(format!(
                    "{key} must be shorter than or equal to {max} characters"
                )));
            }
            Ok(Some(s.clone()))
        }
        Some(_) => Err(bad(format!("{key} must be a string"))),
    }
}

/// Optional boolean field (@IsBoolean).
pub fn opt_bool(body: &Map<String, Value>, key: &str) -> Result<Option<bool>, ApiError> {
    match field(body, key) {
        None => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(bad(format!("{key} must be a boolean value"))),
    }
}

/// Optional integer field (@IsInt + range), exact via i64.
pub fn opt_int(
    body: &Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
) -> Result<Option<i64>, ApiError> {
    match field(body, key) {
        None => Ok(None),
        Some(v) => {
            let n = int_value(v).ok_or_else(|| bad(format!("{key} must be an integer number")))?;
            if n < min || n > max {
                return Err(bad(format!("{key} must be between {min} and {max}")));
            }
            Ok(Some(n))
        }
    }
}

/// JSON number -> i64 when integral (JS Number.isInteger parity).
pub fn int_value(v: &Value) -> Option<i64> {
    let n = v.as_number()?;
    if let Some(i) = n.as_i64() {
        return Some(i);
    }
    let f = n.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0).then_some(f as i64)
}

/// Optional decimal field: exact Decimal range check (money/tax);
/// the original JSON number is preserved for storage, so no float
/// round-trip is introduced.
pub fn opt_decimal(
    body: &Map<String, Value>,
    key: &str,
    min: &str,
    max: Option<&str>,
) -> Result<Option<Value>, ApiError> {
    use std::str::FromStr;
    match field(body, key) {
        None => Ok(None),
        Some(v @ Value::Number(n)) => {
            let d = rust_decimal::Decimal::from_str(&n.to_string())
                .map_err(|_| bad(format!("{key} must be a number")))?;
            let lo = rust_decimal::Decimal::from_str(min).unwrap_or_default();
            let hi = max.and_then(|m| rust_decimal::Decimal::from_str(m).ok());
            if d < lo || hi.is_some_and(|h| d > h) {
                return Err(bad(format!("{key} is out of range")));
            }
            Ok(Some(v.clone()))
        }
        Some(_) => Err(bad(format!("{key} must be a number"))),
    }
}

/// Node email regex /^[^\s@]+@[^\s@]+\.[^\s@]+$/.
pub fn is_email(s: &str) -> bool {
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !s.contains(char::is_whitespace)
        && !domain.contains('@')
        && domain
            .split_once('.')
            .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty())
}

/// Branding image: http(s) URL or data:image/*;base64 (Node pattern).
pub fn is_branding_image_url(s: &str) -> bool {
    if js_len(s) > BRANDING_IMAGE_MAX_LENGTH {
        return false;
    }
    if let Some(rest) = s
        .strip_prefix("http://")
        .or_else(|| s.strip_prefix("https://"))
    {
        return !rest.is_empty() && !rest.contains(char::is_whitespace);
    }
    let Some(rest) = s.strip_prefix("data:image/") else {
        return false;
    };
    let Some((kind, b64)) = rest.split_once(";base64,") else {
        return false;
    };
    let padding = b64.len() - b64.trim_end_matches('=').len();
    matches!(kind, "png" | "jpeg" | "gif" | "webp" | "svg+xml")
        && padding <= 2
        && !b64.trim_end_matches('=').is_empty()
        && b64
            .trim_end_matches('=')
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

/// https URL with a host (Node isHttpsUrl via URL parser).
pub fn is_https_url(s: &str) -> bool {
    let t = s.trim();
    let Some(rest) = t.strip_prefix("https://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty() && !t.contains(char::is_whitespace)
}

/// Public https URL (Node isPublicHttpsUrl: no credentials,
/// localhost, private/reserved IP, or single-label host).
pub fn is_public_https_url(s: &str) -> bool {
    let t = s.trim();
    let Some(rest) = t.strip_prefix("https://") else {
        return false;
    };
    if t.contains(char::is_whitespace) {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') {
        return false;
    }
    let host = authority
        .rsplit_once(':')
        .filter(|(_, p)| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        .map_or(authority, |(h, _)| h)
        .to_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || !host.contains('.')
    {
        return false;
    }
    !is_private_or_reserved_ip(&host)
}

fn is_private_or_reserved_ip(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        let n: Vec<u32> = parts.iter().map(|p| p.parse().unwrap_or(999)).collect();
        let (a, b) = (n[0], n[1]);
        return a == 0
            || a == 10
            || a == 127
            || a >= 224
            || (a == 169 && b == 254)
            || (a == 172 && (16..=31).contains(&b))
            || (a == 192 && b == 168)
            || (a == 100 && (64..=127).contains(&b))
            || (a == 198 && (b == 18 || b == 19));
    }
    let h = host.trim_matches(['[', ']']);
    h == "::1"
        || h == "::"
        || h.starts_with("fe8")
        || h.starts_with("fe9")
        || h.starts_with("fea")
        || h.starts_with("feb")
        || h.starts_with("fc")
        || h.starts_with("fd")
}

/// Graph API version like v21.0.
pub fn is_graph_version(s: &str) -> bool {
    let Some(rest) = s.trim().strip_prefix('v') else {
        return false;
    };
    rest.split_once('.').is_some_and(|(a, b)| {
        !a.is_empty()
            && !b.is_empty()
            && a.bytes().all(|c| c.is_ascii_digit())
            && b.bytes().all(|c| c.is_ascii_digit())
    })
}

/// Google login customer id, Node /^\d{3}-?\d{3}-?\d{4}$/.
pub fn is_login_customer_id(s: &str) -> bool {
    let parts: Vec<&str> = s.trim().split('-').collect();
    let digits = |p: &str| p.bytes().all(|b| b.is_ascii_digit());
    match parts.as_slice() {
        [only] => only.len() == 10 && digits(only),
        [a, b] => {
            ((a.len() == 6 && b.len() == 4) || (a.len() == 3 && b.len() == 7))
                && digits(a)
                && digits(b)
        }
        [a, b, c] => {
            a.len() == 3 && b.len() == 3 && c.len() == 4 && digits(a) && digits(b) && digits(c)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validators_match_node() {
        assert!(is_email("a@b.co"));
        assert!(!is_email("a@b"));
        assert!(!is_email("a b@c.co"));
        assert!(is_branding_image_url("https://x.co/a.png"));
        assert!(is_branding_image_url("data:image/png;base64,iVBORw0="));
        assert!(!is_branding_image_url("data:text/html;base64,PHNjcmlwdD4="));
        assert!(!is_branding_image_url("ftp://x.co/a.png"));
        assert!(is_public_https_url("https://api.example.com/sms"));
        assert!(!is_public_https_url("https://127.0.0.1/sms"));
        assert!(!is_public_https_url("https://192.168.1.1/sms"));
        assert!(!is_public_https_url("http://api.example.com/sms"));
        assert!(!is_public_https_url("https://user:pw@api.example.com/"));
        assert!(is_graph_version("v21.0"));
        assert!(!is_graph_version("21.0"));
        assert!(is_login_customer_id("123-456-7890"));
        assert!(is_login_customer_id("1234567890"));
        assert!(!is_login_customer_id("123-45-7890"));
    }
}
