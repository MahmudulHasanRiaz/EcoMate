//! Pure validation/shaping for wave-22 internal routes. Node
//! evidence: internal/dto/*, sms-gateway/{normalize,sms-segments},
//! email/sms-balance.utils, settings load* parsers (main).
//! Secret values are never logged here; ciphertext detection is
//! prefix-only (`enc:v1:`, EncryptionService.PREFIX).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

/// ParseUUIDPipe parity: invalid uuid -> 400.
pub fn uuid(v: &str) -> Result<String, ApiError> {
    uuid::Uuid::parse_str(v.trim())
        .map(|u| u.to_string())
        .map_err(|_| bad("Validation failed (uuid is expected)"))
}

pub fn body_str<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key).and_then(Value::as_str)
}

/// class-validator @IsString @MinLength/@MaxLength (chars).
pub fn req_str(body: &Value, key: &str, min: usize, max: usize) -> Result<String, ApiError> {
    let v = body_str(body, key).ok_or_else(|| bad(format!("{key} must be a string")))?;
    let n = v.chars().count();
    if n < min {
        return Err(bad(format!(
            "{key} must be longer than or equal to {min} characters"
        )));
    }
    if n > max {
        return Err(bad(format!(
            "{key} must be shorter than or equal to {max} characters"
        )));
    }
    Ok(v.to_string())
}

/// @IsUUID body field.
pub fn req_uuid(body: &Value, key: &str) -> Result<String, ApiError> {
    let v = body_str(body, key).ok_or_else(|| bad(format!("{key} must be a UUID")))?;
    uuid(v).map_err(|_| bad(format!("{key} must be a UUID")))
}

/// Pragmatic @IsEmail parity (validator.js shape, common cases).
pub fn is_email(v: &str) -> bool {
    let v = v.trim();
    if v.len() > 254 || v.contains(char::is_whitespace) {
        return false;
    }
    let Some((local, domain)) = v.rsplit_once('@') else {
        return false;
    };
    !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && domain.contains('.')
        && domain
            .split('.')
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        && domain
            .rsplit('.')
            .next()
            .is_some_and(|t| t.len() >= 2 && t.chars().all(|c| c.is_ascii_alphabetic()))
}

pub fn req_email(body: &Value, key: &str) -> Result<String, ApiError> {
    let v = body_str(body, key).ok_or_else(|| bad(format!("{key} must be an email")))?;
    if !is_email(v) {
        return Err(bad(format!("{key} must be an email")));
    }
    Ok(v.to_string())
}

/// Optional @IsEmail field; present-but-invalid -> 400.
pub fn opt_email(body: &Value, key: &str) -> Result<Option<String>, ApiError> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => req_email(body, key).map(Some),
    }
}

/// Optional @IsString @MaxLength field.
pub fn opt_str(body: &Value, key: &str, max: usize) -> Result<Option<String>, ApiError> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(v)) => {
            if v.chars().count() > max {
                return Err(bad(format!(
                    "{key} must be shorter than or equal to {max} characters"
                )));
            }
            Ok(Some(v.clone()))
        }
        Some(_) => Err(bad(format!("{key} must be a string"))),
    }
}

/// BD mobile normalise (sms-gateway/normalize.ts exact).
pub fn normalize_bd_mobile(raw: &str) -> Option<String> {
    let digits: String = raw
        .chars()
        .filter(|c| !matches!(c, ' ' | '\t' | '\n' | '\r' | '-' | '(' | ')'))
        .collect();
    let mut n = digits.strip_prefix('+').unwrap_or(&digits).to_string();
    if n.starts_with("01") {
        // Node: `880${normalized.slice(1)}` — the 1 is kept.
        n = format!("880{}", &n[1..]);
    }
    let b = n.as_bytes();
    if b.len() == 13
        && n.starts_with("8801")
        && (b'3'..=b'9').contains(&b[4])
        && b.iter().all(u8::is_ascii_digit)
    {
        Some(n)
    } else {
        None
    }
}

const GSM7_BASIC: &str = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ \
!\"#¤%&'()*+,-./0123456789:;<=>?¡ÄÖÑÜ§¿äöñüà\
ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const GSM7_EXT: &str = "^{}\\[~]|€";

/// smsSegments (sms-gateway/sms-segments.ts exact).
pub fn sms_segments(message: &str) -> i64 {
    let gsm = message
        .chars()
        .all(|c| GSM7_BASIC.contains(c) || GSM7_EXT.contains(c));
    let len: usize = if gsm {
        message
            .chars()
            .map(|c| if GSM7_EXT.contains(c) { 2 } else { 1 })
            .sum()
    } else {
        message.encode_utf16().count()
    };
    if len == 0 {
        return 0;
    }
    let (single, concat) = if gsm { (160, 153) } else { (70, 67) };
    if len <= single {
        1
    } else {
        len.div_ceil(concat) as i64
    }
}

/// Sliding-window limiter, in-process (Node RedisRateLimitService
/// in-memory fallback posture; Redis seam absent in PlatformState
/// — named gap, limits/messages exact).
pub fn rate_assert(key: &str, limit: usize, window_ms: u64, message: &str) -> Result<(), ApiError> {
    static BUCKETS: Mutex<Option<HashMap<String, Vec<Instant>>>> = Mutex::new(None);
    let now = Instant::now();
    let window = Duration::from_millis(window_ms);
    let mut guard = BUCKETS.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    // Opportunistic prune so keys cannot grow unbounded.
    if map.len() > 10_000 {
        map.retain(|_, v| v.iter().any(|t| now.duration_since(*t) < window));
    }
    let hits = map.entry(key.to_string()).or_default();
    hits.retain(|t| now.duration_since(*t) < window);
    if hits.len() >= limit {
        return Err(ApiError(HttpError::new(429, message.to_string())));
    }
    hits.push(now);
    Ok(())
}

/// Auth-mail cross-field rules (dto/auth-mail-send.dto.ts exact;
/// messages never echo OTP/URL).
pub fn assert_auth_mail(
    kind: &str,
    otp: Option<&str>,
    url: Option<&str>,
    auth_host: &str,
    base_domains: &[String],
) -> Result<(), ApiError> {
    const OTP_KINDS: [&str; 3] = [
        "otp-sign-in",
        "otp-forget-password",
        "otp-email-verification",
    ];
    if OTP_KINDS.contains(&kind) {
        let ok = otp.is_some_and(|o| o.len() == 6 && o.bytes().all(|b| b.is_ascii_digit()));
        if !ok {
            return Err(bad("A 6-digit OTP is required for this mail kind."));
        }
        if url.is_some() {
            return Err(bad("A link URL is not allowed for this mail kind."));
        }
        return Ok(());
    }
    if matches!(
        kind,
        "mfa-enabled" | "mfa-disabled" | "mfa-reset" | "mfa-policy-required"
    ) {
        // Notification kinds: no OTP, no link.
        if otp.is_some() || url.is_some() {
            return Err(bad("MFA notification mail carries no OTP or link."));
        }
        return Ok(());
    }
    if otp.is_some() {
        return Err(bad("An OTP is not allowed for this mail kind."));
    }
    let url = url.filter(|u| !u.is_empty());
    let Some(url) = url else {
        return Err(bad("A link URL is required for this mail kind."));
    };
    let Some(rest) = url.strip_prefix("https://") else {
        // Node distinguishes unparseable vs non-https; a scheme-ful
        // non-https URL parses, a schemeless one does not.
        return Err(if url.contains("://") {
            bad("The link URL must use https.")
        } else {
            bad("The link URL is not a valid URL.")
        });
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err(bad("The link URL is not a valid URL."));
    }
    if authority.contains('@') {
        return Err(bad("The link URL must not contain credentials."));
    }
    let host = authority
        .rsplit(':')
        .next_back()
        .map(|_| authority.split(':').next().unwrap_or(""))
        .unwrap_or("")
        .to_lowercase();
    let is_auth = host == auth_host.to_lowercase();
    let is_tenant = base_domains.iter().any(|base| {
        let parent = base.to_lowercase();
        host != parent && host.ends_with(&format!(".{parent}"))
    });
    if !is_auth && !is_tenant {
        return Err(bad("The link URL host is not allowed."));
    }
    Ok(())
}

/// SaaS balance settings (saas_smtp / saas_sms) parsed with Node
/// loadSaasSmtp/loadSaasSms defensive defaults.
#[derive(Clone, Debug)]
pub struct BalanceSettings {
    pub unit: String,
    pub price_per_unit: Option<f64>,
    pub price_text: Option<String>,
    pub low_balance_threshold: i64,
    pub expiry_mode: String,
    pub expiry_days: i64,
    pub expiry_warn_days: i64,
}

fn as_number(v: Option<&Value>, fallback: f64) -> f64 {
    v.and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .unwrap_or(fallback)
}

pub fn balance_settings(stored: &Value, per_unit: &str) -> BalanceSettings {
    let obj = stored.as_object();
    let get = |k: &str| obj.and_then(|o| o.get(k));
    let expiry = get("expiry").and_then(Value::as_object);
    let eget = |k: &str| expiry.and_then(|o| o.get(k));
    let price = get("pricePerUnit")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0);
    BalanceSettings {
        unit: if get("unit").and_then(Value::as_str) == Some("PER_1000") {
            "PER_1000".into()
        } else {
            per_unit.into()
        },
        price_per_unit: price,
        price_text: price.map(|_| {
            get("pricePerUnit")
                .map(Value::to_string)
                .unwrap_or_default()
        }),
        low_balance_threshold: (as_number(get("lowBalanceThreshold"), 10.0).floor() as i64).max(0),
        expiry_mode: match eget("mode").and_then(Value::as_str) {
            Some(m @ ("FIXED_DAYS" | "END_OF_PERIOD")) => m.into(),
            _ => "NONE".into(),
        },
        expiry_days: (as_number(eget("days"), 90.0).floor() as i64).max(1),
        expiry_warn_days: (as_number(eget("warnDays"), 7.0).floor() as i64).max(0),
    }
}

impl BalanceSettings {
    pub fn unit_size(&self) -> i128 {
        if self.unit == "PER_1000" { 1000 } else { 1 }
    }
    pub fn rate_configured(&self) -> bool {
        self.price_per_unit.is_some_and(|p| p > 0.0)
    }
    /// floor(amountPoisha/100 / price * unitSize), exact rational
    /// from the stored price text (Node emailsForAmountExact).
    pub fn units_for_amount(&self, amount_poisha: i128) -> i64 {
        if !self.rate_configured() || amount_poisha <= 0 {
            return 0;
        }
        let (num, scale) = decimal_rational(self.price_text.as_deref().unwrap_or("0"));
        if num <= 0 {
            return 0;
        }
        // amount(BDT)=poisha/100; units = amount*unitSize/price
        let units = amount_poisha * self.unit_size() * 10i128.pow(scale) / (100 * num);
        units.clamp(0, i64::MAX as i128) as i64
    }
    /// price/unitSize as JSON number (Node minimumTopUpBDT).
    pub fn minimum_bdt(&self) -> Value {
        match self.price_per_unit {
            Some(p) if p > 0.0 => serde_json::Number::from_f64(p / self.unit_size() as f64)
                .map_or(Value::Null, Value::Number),
            _ => Value::Null,
        }
    }
    /// Minimum text for the 400 message (Node minimumTopUpText:
    /// BigNumber toString of price/unitSize).
    pub fn minimum_text(&self) -> String {
        let (num, scale) = decimal_rational(self.price_text.as_deref().unwrap_or("0"));
        if num <= 0 {
            return "0".into();
        }
        // price/unitSize: shift scale by 3 for PER_1000.
        let extra = if self.unit_size() == 1000 { 3 } else { 0 };
        decimal_text(num, scale + extra)
    }
}

/// Exact (numerator, scale) for a plain/exponent decimal text.
pub fn decimal_rational(text: &str) -> (i128, u32) {
    let t = text.trim();
    let plain = if t.contains(['e', 'E']) {
        t.parse::<f64>()
            .map(|v| format!("{v:.10}"))
            .unwrap_or_else(|_| "0".into())
    } else {
        t.to_string()
    };
    let (neg, rest) = match plain.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, plain.strip_prefix('+').unwrap_or(&plain)),
    };
    let (whole, frac) = match rest.split_once('.') {
        Some((w, f)) => (w, f.trim_end_matches('0')),
        None => (rest, ""),
    };
    let digits = format!("{whole}{frac}");
    let num: i128 = digits.parse().unwrap_or(0);
    (if neg { -num } else { num }, frac.len() as u32)
}

fn decimal_text(num: i128, scale: u32) -> String {
    if scale == 0 {
        return num.to_string();
    }
    let sign = if num < 0 { "-" } else { "" };
    let digits = format!("{:0>width$}", num.abs(), width = scale as usize + 1);
    let split = digits.len() - scale as usize;
    let frac = digits[split..].trim_end_matches('0');
    if frac.is_empty() {
        format!("{sign}{}", &digits[..split])
    } else {
        format!("{sign}{}.{frac}", &digits[..split])
    }
}

/// True when a stored secret is ciphertext (enc:v1: prefix).
pub fn is_ciphertext(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.starts_with("enc:v1:"))
}

fn s_or_null(v: Option<&Value>) -> Value {
    match v.and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(s) => json!(s),
        None => Value::Null,
    }
}

fn b_or_false(v: Option<&Value>) -> bool {
    v.and_then(Value::as_bool).unwrap_or(false)
}

/// Shape one secret-settings section; Err(()) = a secret field is
/// ciphertext and the decryption seam is absent (caller 501s,
/// never returns ciphertext). Legacy plaintext passes through
/// exactly as Node returns it to the service-token caller.
pub fn shape_secret_section(
    stored: &Value,
    fields: &[(&str, bool)], // (name, is_secret); enabled handled first
) -> Result<Value, ()> {
    let obj = stored.as_object();
    let mut out = serde_json::Map::new();
    out.insert(
        "enabled".into(),
        json!(b_or_false(obj.and_then(|o| o.get("enabled")))),
    );
    for (name, secret) in fields {
        let v = obj.and_then(|o| o.get(*name));
        if *secret && v.is_some_and(is_ciphertext) {
            return Err(());
        }
        out.insert((*name).into(), s_or_null(v));
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn mobile_and_segments() {
        assert_eq!(
            normalize_bd_mobile("+880 1712-345678").as_deref(),
            Some("8801712345678")
        );
        assert_eq!(
            normalize_bd_mobile("01712345678").as_deref(),
            Some("8801712345678")
        );
        assert!(normalize_bd_mobile("01212345678").is_none());
        assert_eq!(sms_segments(""), 0);
        assert_eq!(sms_segments(&"a".repeat(160)), 1);
        assert_eq!(sms_segments(&"a".repeat(161)), 2);
        assert_eq!(sms_segments(&"€".repeat(80)), 1);
        assert_eq!(sms_segments(&"ক".repeat(70)), 1);
        assert_eq!(sms_segments(&"ক".repeat(71)), 2);
    }

    #[test]
    fn auth_mail_rules() {
        let bases = vec!["faah.net".to_string()];
        assert!(
            assert_auth_mail(
                "otp-sign-in",
                Some("123456"),
                None,
                "auth.ecomate.bd",
                &bases
            )
            .is_ok()
        );
        assert!(
            assert_auth_mail(
                "otp-sign-in",
                Some("12345"),
                None,
                "auth.ecomate.bd",
                &bases
            )
            .is_err()
        );
        assert!(
            assert_auth_mail(
                "reset",
                None,
                Some("https://shop.faah.net/reset?token=x"),
                "auth.ecomate.bd",
                &bases
            )
            .is_ok()
        );
        assert!(
            assert_auth_mail(
                "reset",
                None,
                Some("https://evil.example/reset"),
                "auth.ecomate.bd",
                &bases
            )
            .is_err()
        );
        assert!(
            assert_auth_mail(
                "reset",
                None,
                Some("https://user:pw@auth.ecomate.bd/r"),
                "auth.ecomate.bd",
                &bases
            )
            .is_err()
        );
    }

    #[test]
    fn balance_math_exact() {
        let s = balance_settings(
            &json!({"unit":"PER_1000","pricePerUnit":500,"expiry":{"mode":"FIXED_DAYS","days":90,"warnDays":7}}),
            "PER_EMAIL",
        );
        assert_eq!(s.units_for_amount(50_000), 1000); // ৳500
        assert_eq!(s.units_for_amount(49), 0);
        assert_eq!(s.minimum_text(), "0.5");
        let s = balance_settings(&json!({"pricePerUnit":0.5}), "PER_EMAIL");
        assert_eq!(s.units_for_amount(50_000), 1000);
        assert_eq!(s.minimum_text(), "0.5");
    }

    #[test]
    fn secret_shaping() {
        let v = shape_secret_section(
            &json!({"enabled":true,"clientId":"id","clientSecret":"plain"}),
            &[("clientId", false), ("clientSecret", true)],
        )
        .unwrap();
        assert_eq!(v["clientSecret"], "plain");
        assert!(
            shape_secret_section(
                &json!({"clientSecret":"enc:v1:aa:bb:cc"}),
                &[("clientSecret", true)]
            )
            .is_err()
        );
        let v = shape_secret_section(&Value::Null, &[("clientId", false)]).unwrap();
        assert_eq!(v, json!({"enabled": false, "clientId": null}));
    }
}
