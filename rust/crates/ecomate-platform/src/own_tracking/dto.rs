//! Own-tracking pure rules (Node own-tracking.controller +
//! service, main): settings shape/defaults, public/browser
//! views (secret never in either), update validation with Node
//! messages, relay event allowlist + DTO validation.

use serde_json::{Value, json};

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub const OWN_TRACKING_KEY: &str = "own_tracking";
pub const AD_TRACKING_KEY: &str = "ad_tracking";
/// Relay allowlist (Node EVENT_MAP keys).
pub const OWN_TRACKING_EVENTS: [&str; 1] = ["CompleteRegistration"];

#[derive(Clone, Default)]
pub struct OwnConfig {
    pub consent_required: bool,
    pub ga4_measurement_id: String,
    /// Plaintext in memory only; never returned/logged.
    pub ga4_api_secret: Option<String>,
    pub ga4_enabled: bool,
    pub clarity_project_id: String,
    pub clarity_enabled: bool,
    pub ads_conversion_id: String,
    pub ads_signup_label: String,
    pub ads_lead_label: String,
    pub ads_enabled: bool,
}

impl OwnConfig {
    pub fn defaults() -> Self {
        Self {
            ga4_enabled: true,
            clarity_enabled: true,
            ads_enabled: true,
            ..Self::default()
        }
    }
}

/// Reused ad_tracking platform credential (decrypted token in
/// memory only).
#[derive(Clone, Default)]
pub struct AdPlatform {
    pub pixel_id: String,
    pub access_token: Option<String>,
    pub enabled: bool,
}

fn as_string(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().to_string()
}
fn as_bool(v: Option<&Value>, fallback: bool) -> bool {
    v.and_then(Value::as_bool).unwrap_or(fallback)
}

/// Parse stored own_tracking value; `decrypt` maps the stored
/// apiSecret (enc:v1:… or legacy plaintext) to plaintext or
/// None (fail closed — GA4 server dispatch disabled).
pub fn parse_stored(stored: &Value, decrypt: impl Fn(&str) -> Option<String>) -> OwnConfig {
    let mut cfg = OwnConfig::defaults();
    if !stored.is_object() {
        return cfg;
    }
    cfg.consent_required = as_bool(stored.get("consentRequired"), false);
    if let Some(ga4) = stored.get("ga4") {
        cfg.ga4_measurement_id = as_string(ga4.get("measurementId"));
        cfg.ga4_enabled = as_bool(ga4.get("enabled"), true);
        let secret = as_string(ga4.get("apiSecret"));
        if !secret.is_empty() {
            cfg.ga4_api_secret = decrypt(&secret);
        }
    }
    if let Some(clarity) = stored.get("clarity") {
        cfg.clarity_project_id = as_string(clarity.get("projectId"));
        cfg.clarity_enabled = as_bool(clarity.get("enabled"), true);
    }
    if let Some(ads) = stored.get("googleAds") {
        cfg.ads_conversion_id = as_string(ads.get("conversionId"));
        cfg.ads_signup_label = as_string(ads.get("signupLabel"));
        cfg.ads_lead_label = as_string(ads.get("leadLabel"));
        cfg.ads_enabled = as_bool(ads.get("enabled"), true);
    }
    cfg
}

/// Parse one ad_tracking platform entry (token decrypted by
/// caller-supplied closure, same fail-closed rule).
pub fn parse_ad_platform(
    stored: &Value,
    platform: &str,
    decrypt: impl Fn(&str) -> Option<String>,
) -> AdPlatform {
    let entry = stored.get(platform);
    let token = entry
        .map(|e| as_string(e.get("accessToken")))
        .unwrap_or_default();
    AdPlatform {
        pixel_id: entry
            .map(|e| as_string(e.get("pixelId")))
            .unwrap_or_default(),
        access_token: if token.is_empty() {
            None
        } else {
            decrypt(&token)
        },
        enabled: entry.is_some_and(|e| as_bool(e.get("enabled"), true)),
    }
}

/// Operator view (Node getPublic): ids + presence flags only.
pub fn public_view(cfg: &OwnConfig, meta: &AdPlatform, tiktok: &AdPlatform) -> Value {
    json!({
        "consentRequired": cfg.consent_required,
        "ga4": {
            "measurementId": cfg.ga4_measurement_id,
            "hasApiSecret": cfg.ga4_api_secret.is_some(),
            "configured": cfg.ga4_enabled && !cfg.ga4_measurement_id.is_empty(),
            "serverConfigured": cfg.ga4_enabled
                && !cfg.ga4_measurement_id.is_empty()
                && cfg.ga4_api_secret.is_some(),
            "enabled": cfg.ga4_enabled,
        },
        "clarity": {
            "projectId": cfg.clarity_project_id,
            "configured": cfg.clarity_enabled && !cfg.clarity_project_id.is_empty(),
            "enabled": cfg.clarity_enabled,
        },
        "googleAds": {
            "conversionId": cfg.ads_conversion_id,
            "signupLabel": cfg.ads_signup_label,
            "leadLabel": cfg.ads_lead_label,
            "configured": cfg.ads_enabled && !cfg.ads_conversion_id.is_empty(),
            "enabled": cfg.ads_enabled,
        },
        "meta": {
            "pixelId": meta.pixel_id,
            "hasToken": meta.access_token.is_some(),
            "enabled": meta.enabled,
        },
        "tiktok": {
            "pixelId": tiktok.pixel_id,
            "hasToken": tiktok.access_token.is_some(),
            "enabled": tiktok.enabled,
        },
    })
}

/// Browser config (Node getBrowserConfig): enabled+configured
/// ids only, else null. No secret ever.
pub fn browser_config(cfg: &OwnConfig, meta: &AdPlatform, tiktok: &AdPlatform) -> Value {
    let pub_view = public_view(cfg, meta, tiktok);
    let configured = |section: &str| pub_view[section]["configured"].as_bool() == Some(true);
    let or_null = |ok: bool, v: &str| {
        if ok && !v.is_empty() {
            json!(v)
        } else {
            Value::Null
        }
    };
    json!({
        "ga4MeasurementId": or_null(configured("ga4"), &cfg.ga4_measurement_id),
        "clarityProjectId": or_null(configured("clarity"), &cfg.clarity_project_id),
        "googleAdsConversionId": or_null(configured("googleAds"), &cfg.ads_conversion_id),
        "googleAdsSignupLabel": or_null(configured("googleAds"), &cfg.ads_signup_label),
        "googleAdsLeadLabel": or_null(configured("googleAds"), &cfg.ads_lead_label),
        "metaPixelId": or_null(meta.enabled, &meta.pixel_id),
        "tiktokPixelId": or_null(tiktok.enabled, &tiktok.pixel_id),
        "consentRequired": cfg.consent_required,
    })
}

fn bad(message: &str) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn validation(messages: Vec<String>) -> ApiError {
    ApiError(HttpError::validation(messages))
}

/// DTO type/length gate (Node UpdateOwnTrackingDto), then the
/// service format rules. Mutates `cfg` (partial update;
/// ga4ApiSecret omitted = keep, empty = clear).
pub fn apply_update(cfg: &mut OwnConfig, body: &Value) -> Result<(), ApiError> {
    let mut errors: Vec<String> = Vec::new();
    for (field, max) in [
        ("ga4MeasurementId", 30),
        ("ga4ApiSecret", 200),
        ("clarityProjectId", 30),
        ("googleAdsConversionId", 30),
        ("googleAdsSignupLabel", 60),
        ("googleAdsLeadLabel", 60),
    ] {
        match &body[field] {
            Value::Null => {}
            Value::String(s) if s.chars().count() <= max => {}
            Value::String(_) => errors.push(format!(
                "{field} must be shorter than or equal to {max} characters"
            )),
            _ => errors.push(format!("{field} must be a string")),
        }
    }
    for field in [
        "ga4Enabled",
        "clarityEnabled",
        "googleAdsEnabled",
        "consentRequired",
    ] {
        if !body[field].is_null() && !body[field].is_boolean() {
            errors.push(format!("{field} must be a boolean value"));
        }
    }
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    if let Some(raw) = body["ga4MeasurementId"].as_str() {
        let id = raw.trim().to_ascii_uppercase();
        if !id.is_empty() && !ga4_id_ok(&id) {
            return Err(bad("GA4 measurement ID must look like G-XXXXXXXXXX"));
        }
        cfg.ga4_measurement_id = id;
    }
    if let Some(raw) = body["ga4ApiSecret"].as_str() {
        let secret = raw.trim();
        if secret.chars().count() > 200 {
            return Err(bad("GA4 api_secret must be at most 200 characters"));
        }
        cfg.ga4_api_secret = (!secret.is_empty()).then(|| secret.to_string());
    }
    if let Some(v) = body["ga4Enabled"].as_bool() {
        cfg.ga4_enabled = v;
    }
    if let Some(raw) = body["clarityProjectId"].as_str() {
        let id = raw.trim().to_ascii_lowercase();
        if !id.is_empty() && !clarity_id_ok(&id) {
            return Err(bad(
                "Clarity project ID must be the alphanumeric id from the Clarity setup snippet",
            ));
        }
        cfg.clarity_project_id = id;
    }
    if let Some(v) = body["clarityEnabled"].as_bool() {
        cfg.clarity_enabled = v;
    }
    if let Some(raw) = body["googleAdsConversionId"].as_str() {
        let id = raw.trim().to_ascii_uppercase();
        if !id.is_empty() && !ads_id_ok(&id) {
            return Err(bad("Google Ads conversion ID must look like AW-123456789"));
        }
        cfg.ads_conversion_id = id;
    }
    for (field, slot) in [
        ("googleAdsSignupLabel", &mut cfg.ads_signup_label),
        ("googleAdsLeadLabel", &mut cfg.ads_lead_label),
    ] {
        if let Some(raw) = body[field].as_str() {
            let label = raw.trim();
            if !label_ok(label) {
                return Err(bad(
                    "Google Ads conversion label contains invalid characters",
                ));
            }
            *slot = label.to_string();
        }
    }
    if let Some(v) = body["googleAdsEnabled"].as_bool() {
        cfg.ads_enabled = v;
    }
    if let Some(v) = body["consentRequired"].as_bool() {
        cfg.consent_required = v;
    }
    Ok(())
}

/// ^G-[A-Z0-9]{4,20}$ (case already uppercased).
fn ga4_id_ok(id: &str) -> bool {
    id.strip_prefix("G-").is_some_and(|rest| {
        (4..=20).contains(&rest.len())
            && rest
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    })
}
/// ^[a-z0-9]{6,20}$ (already lowercased).
fn clarity_id_ok(id: &str) -> bool {
    (6..=20).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}
/// ^AW-[0-9]{5,20}$
fn ads_id_ok(id: &str) -> bool {
    id.strip_prefix("AW-").is_some_and(|rest| {
        (5..=20).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_digit())
    })
}
/// ^[A-Za-z0-9_-]{0,60}$
fn label_ok(label: &str) -> bool {
    label.len() <= 60
        && label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Stored JSON for upsert; `encrypt` seals the apiSecret
/// (enc:v1:…), absent secret = field omitted (Node update()).
pub fn stored_value(
    cfg: &OwnConfig,
    encrypt: impl Fn(&str) -> Result<String, ApiError>,
) -> Result<Value, ApiError> {
    let mut ga4 = json!({
        "measurementId": cfg.ga4_measurement_id,
        "enabled": cfg.ga4_enabled,
    });
    if let Some(secret) = &cfg.ga4_api_secret {
        ga4["apiSecret"] = json!(encrypt(secret)?);
    }
    Ok(json!({
        "consentRequired": cfg.consent_required,
        "ga4": ga4,
        "clarity": {
            "projectId": cfg.clarity_project_id,
            "enabled": cfg.clarity_enabled,
        },
        "googleAds": {
            "conversionId": cfg.ads_conversion_id,
            "signupLabel": cfg.ads_signup_label,
            "leadLabel": cfg.ads_lead_label,
            "enabled": cfg.ads_enabled,
        },
    }))
}

/// Relay event input (Node OwnTrackingEventDto).
#[derive(Default)]
#[allow(dead_code)]
pub struct TrackingEvent {
    pub event: String,
    pub event_id: String,
    pub email: Option<String>,
    pub event_source_url: Option<String>,
    pub fbp: Option<String>,
    pub fbc: Option<String>,
    pub ttclid: Option<String>,
    pub ttp: Option<String>,
    pub ga4_client_id: Option<String>,
    pub ga4_browser_fired: bool,
}

pub fn parse_event(body: &Value) -> Result<TrackingEvent, ApiError> {
    let mut errors: Vec<String> = Vec::new();
    let event = body["event"].as_str().unwrap_or_default();
    if !OWN_TRACKING_EVENTS.contains(&event) {
        errors.push(format!(
            "event must be one of the following values: {}",
            OWN_TRACKING_EVENTS.join(", ")
        ));
    }
    let event_id = body["eventId"].as_str().unwrap_or_default();
    if !body["eventId"].is_string() {
        errors.push("eventId must be a string".into());
    } else if event_id.chars().count() > 100 {
        errors.push("eventId must be shorter than or equal to 100 characters".into());
    }
    for (field, max) in [
        ("email", 254),
        ("eventSourceUrl", 2048),
        ("fbp", 200),
        ("fbc", 500),
        ("ttclid", 500),
        ("ttp", 200),
        ("ga4ClientId", 100),
    ] {
        match &body[field] {
            Value::Null => {}
            Value::String(s) if s.chars().count() <= max => {}
            Value::String(_) => errors.push(format!(
                "{field} must be shorter than or equal to {max} characters"
            )),
            _ => errors.push(format!("{field} must be a string")),
        }
    }
    if let Some(email) = body["email"].as_str()
        && !email_shape(email)
    {
        errors.push("email must be an email".into());
    }
    if !body["ga4BrowserFired"].is_null() && !body["ga4BrowserFired"].is_boolean() {
        errors.push("ga4BrowserFired must be a boolean value".into());
    }
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    let opt = |field: &str| body[field].as_str().map(str::to_string);
    Ok(TrackingEvent {
        event: event.to_string(),
        event_id: event_id.to_string(),
        email: opt("email"),
        event_source_url: opt("eventSourceUrl"),
        fbp: opt("fbp"),
        fbc: opt("fbc"),
        ttclid: opt("ttclid"),
        ttp: opt("ttp"),
        ga4_client_id: opt("ga4ClientId"),
        ga4_browser_fired: body["ga4BrowserFired"].as_bool().unwrap_or(false),
    })
}

fn email_shape(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && value.bytes().all(|b| !b.is_ascii_whitespace())
}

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

/// SHA-256 (no crypto dep in this crate; same implementation
/// as tenants::config). Returns lowercase hex.
pub fn sha256_hex(data: &[u8]) -> String {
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
    h.iter().map(|v| format!("{v:08x}")).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn sha256_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn update_validation_and_secret_keep_clear() {
        let mut cfg = OwnConfig::defaults();
        cfg.ga4_api_secret = Some("keep".into());
        apply_update(&mut cfg, &json!({"ga4MeasurementId": " g-abc123 "})).unwrap();
        assert_eq!(cfg.ga4_measurement_id, "G-ABC123");
        assert_eq!(cfg.ga4_api_secret.as_deref(), Some("keep"));
        apply_update(&mut cfg, &json!({"ga4ApiSecret": ""})).unwrap();
        assert!(cfg.ga4_api_secret.is_none());
        assert!(apply_update(&mut cfg, &json!({"ga4MeasurementId": "nope"})).is_err());
        assert!(apply_update(&mut cfg, &json!({"clarityProjectId": "bad id!"})).is_err());
        assert!(apply_update(&mut cfg, &json!({"googleAdsConversionId": "AW-1"})).is_err());
    }

    #[test]
    fn views_never_carry_secret() {
        let mut cfg = OwnConfig::defaults();
        cfg.ga4_measurement_id = "G-ABC123".into();
        cfg.ga4_api_secret = Some("topsecret".into());
        let meta = AdPlatform {
            pixel_id: "123".into(),
            access_token: Some("tok".into()),
            enabled: true,
        };
        let view = public_view(&cfg, &meta, &AdPlatform::default());
        assert_eq!(view["ga4"]["hasApiSecret"], true);
        assert!(!view.to_string().contains("topsecret"));
        assert!(!view.to_string().contains("\"tok\""));
        let browser = browser_config(&cfg, &meta, &AdPlatform::default());
        assert_eq!(browser["ga4MeasurementId"], "G-ABC123");
        assert_eq!(browser["metaPixelId"], "123");
        assert_eq!(browser["tiktokPixelId"], Value::Null);
    }

    #[test]
    fn event_allowlist() {
        assert!(parse_event(&json!({"event": "Lead", "eventId": "x"})).is_err());
        assert!(parse_event(&json!({"event": "CompleteRegistration", "eventId": "x"})).is_ok());
    }
}
