//! Pure settings rules, Node-parity. Config-sourced truth:
//! absent config = hidden/absent, never fabricated defaults
//! on customer surfaces; secret values never leave in plaintext.

use super::errors::SettingsError;
use super::model::{
    AuthProviderView, BrandDisplay, LoginMethod, LoginMethods, MASKED_CLIENT_SECRET,
    SettingFamilyEntitlements, SettingMap, SmtpPublicView,
};

/// Node SECRET_SETTING_KEY_RE:
/// /(secret|password|passwd|_pass$|access_token|api_key|private_key|credential)/i
/// Pattern-based so future secret keys are covered by default.
#[must_use]
pub fn is_secret_setting_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.ends_with("_pass")
        || lower.contains("access_token")
        || lower.contains("api_key")
        || lower.contains("private_key")
        || lower.contains("credential")
}

/// Node redactSecretSettings: secret value -> "", presence as
/// `<key>_set` = "true". smtp_pass keeps historical mask (caller
/// sets it); `_set` keys untouched. Empty secret stays empty
/// with no `_set` flag added.
pub fn redact_secret_settings(map: &mut SettingMap) {
    let keys: Vec<String> = map.keys().cloned().collect();
    for key in keys {
        if key.ends_with("_set") || key == "smtp_pass" {
            continue;
        }
        if is_secret_setting_key(&key) && map.get(&key).is_some_and(|v| !v.is_empty()) {
            map.insert(format!("{key}_set"), "true".to_string());
            map.insert(key, String::new());
        }
    }
}

/// Write-path decision for one setting submission: empty or mask
/// submission for a secret key means "keep the stored one" so
/// editors round-tripping the redacted map cannot wipe a
/// credential. Returns true when the value should be persisted.
#[must_use]
pub fn should_persist_setting(key: &str, submitted: &str) -> bool {
    !(is_secret_setting_key(key) && (submitted.is_empty() || submitted == MASKED_CLIENT_SECRET))
}

/// Feature-gated families stripped from generic dump without the
/// add-on (system-settings getAll): smtp_* needs smtp_server,
/// storage_* needs s3_storage, price_label needs admin_price_tags.
pub fn strip_unentitled_families(map: &mut SettingMap, ent: SettingFamilyEntitlements) {
    if !ent.smtp_server {
        map.retain(|k, _| !k.starts_with("smtp_"));
    }
    if !ent.s3_storage {
        map.retain(|k, _| !k.starts_with("storage_"));
    }
    if !ent.admin_price_tags {
        map.remove("price_label");
    }
}

/// Stored brand colour must be valid hex (#rgb/#rrggbb) else the
/// fallback; invalid stored value never injects arbitrary CSS.
#[must_use]
pub fn brand_color(map: &SettingMap, key: &str, fallback: &str) -> String {
    let value = map.get(key).map_or("", |v| v.trim());
    let hex = value.strip_prefix('#').unwrap_or("");
    let valid = (hex.len() == 3 || hex.len() == 6) && hex.chars().all(|c| c.is_ascii_hexdigit());
    if valid {
        value.to_string()
    } else {
        fallback.to_string()
    }
}

/// Brand display = store_systems JSON first entry's display;
/// only known modes pass, anything else defaults to name.
#[must_use]
pub fn brand_display(raw: Option<&str>) -> BrandDisplay {
    let parsed: Option<serde_json::Value> = raw.and_then(|r| serde_json::from_str(r).ok());
    match parsed
        .as_ref()
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|f| f.get("display"))
        .and_then(|d| d.as_str())
    {
        Some("logo") => BrandDisplay::Logo,
        Some("name+logo") => BrandDisplay::NameLogo,
        _ => BrandDisplay::Name,
    }
}

/// Login-methods normalization (Node loginMethods): malformed/
/// missing -> defaults; phoneOtp only when stored on AND SMS
/// usable; all-off -> defaults (never lock staff out); default
/// must name an enabled method else first enabled wins.
#[must_use]
pub fn normalize_login_methods(raw: Option<&str>, sms_available: bool) -> LoginMethods {
    let fallback = LoginMethods::default();
    let Some(parsed) = raw.and_then(|r| serde_json::from_str::<serde_json::Value>(r).ok()) else {
        return fallback;
    };
    let Some(rec) = parsed.as_object() else {
        return fallback;
    };
    let bool_or = |key: &str, def: bool| rec.get(key).and_then(|v| v.as_bool()).unwrap_or(def);
    let password = bool_or("password", true);
    let email_otp = bool_or("emailOtp", true);
    let phone_otp = bool_or("phoneOtp", false) && sms_available;
    if !password && !email_otp && !phone_otp {
        return fallback;
    }
    let mut enabled = Vec::new();
    if password {
        enabled.push(LoginMethod::Password);
    }
    if email_otp {
        enabled.push(LoginMethod::EmailOtp);
    }
    if phone_otp {
        enabled.push(LoginMethod::PhoneOtp);
    }
    let requested = match rec.get("default").and_then(|v| v.as_str()) {
        Some("emailOtp") => LoginMethod::EmailOtp,
        Some("phoneOtp") => LoginMethod::PhoneOtp,
        _ => LoginMethod::Password,
    };
    let default = if enabled.contains(&requested) {
        requested
    } else {
        enabled[0]
    };
    LoginMethods {
        password,
        email_otp,
        phone_otp,
        default,
    }
}

/// Social providers offered: union of env-configured (both id
/// and secret non-empty) and platform-advertised, fixed order
/// google/github/facebook, fail-closed on missing halves.
#[must_use]
pub fn social_providers(env_configured: &[&str], platform_providers: &[&str]) -> Vec<&'static str> {
    ["google", "github", "facebook"]
        .into_iter()
        .filter(|p| env_configured.contains(p) || platform_providers.contains(p))
        .collect()
}

/// Auth-provider public row: secret masked or empty, never plain.
#[must_use]
pub fn auth_provider_view(
    provider: &str,
    is_enabled: bool,
    client_id_decrypted: Option<&str>,
    has_stored_secret: bool,
) -> AuthProviderView {
    AuthProviderView {
        provider: provider.to_string(),
        is_enabled,
        client_id: client_id_decrypted.unwrap_or("").to_string(),
        client_secret: if has_stored_secret {
            MASKED_CLIENT_SECRET.to_string()
        } else {
            String::new()
        },
        has_client_secret: has_stored_secret,
    }
}

/// Auth upsert: mask submission = unchanged (never persisted);
/// absent = unchanged; anything else (incl. empty) persists.
#[must_use]
pub fn auth_secret_should_persist(submitted: Option<&str>) -> bool {
    matches!(submitted, Some(v) if v != MASKED_CLIENT_SECRET)
}

/// SMTP BYO completeness: host + valid port; username without
/// password is a misconfiguration (smtp-settings.service).
#[must_use]
pub fn smtp_byo_complete(view: &SmtpPublicView, has_decrypted_password: bool) -> bool {
    if view.host.as_deref().is_none_or(|h| h.trim().is_empty()) {
        return false;
    }
    if view.port.is_none_or(|p| p == 0) {
        return false;
    }
    if view
        .username
        .as_deref()
        .is_some_and(|u| !u.trim().is_empty())
        && !has_decrypted_password
    {
        return false;
    }
    true
}

/// Node sanitizeSmtpErrorMessage: credential fragments redacted
/// (`key: [redacted]`, URL userinfo, Authorization), operator
/// hint prefixed, capped 300 chars, never empty.
#[must_use]
pub fn sanitize_smtp_error(raw: &str) -> String {
    let mut text = redact_key_values(raw.trim());
    text = redact_url_userinfo(&text);
    text = redact_authorization(&text);
    let lower = text.to_ascii_lowercase();
    let hint = if lower.contains("invalid login")
        || lower.contains("authentication failed")
        || contains_word(&lower, "535")
        || contains_word(&lower, "530")
    {
        Some("SMTP authentication failed")
    } else if lower.contains("econnrefused") || lower.contains("connection refused") {
        Some("Could not connect to the SMTP server")
    } else if lower.contains("timed out") {
        Some("Connection to the SMTP server timed out")
    } else if lower.contains("enotfound")
        || lower.contains("getaddrinfo")
        || lower.contains("dns lookup")
    {
        Some("SMTP host could not be resolved")
    } else if lower.contains("certificate")
        || lower.contains("self signed")
        || lower.contains("unable to verify the first certificate")
    {
        Some("TLS certificate problem")
    } else if lower.contains("wrong version number")
        || lower.contains("handshake failure")
        || lower.contains("ssl routines")
        || contains_word(&lower, "tls")
    {
        Some("TLS handshake failed")
    } else {
        None
    };
    let combined = match hint {
        Some(h) => format!("{h}: {text}"),
        None => text,
    };
    // Node slice(0,300) is UTF-16 units; chars is the safe analogue.
    let trimmed: String = combined.chars().take(300).collect();
    let trimmed = trimmed.trim().to_string();
    if trimmed.is_empty() {
        "SMTP operation failed.".to_string()
    } else {
        trimmed
    }
}

fn contains_word(haystack: &str, word: &str) -> bool {
    haystack.match_indices(word).any(|(i, _)| {
        let before_ok = i == 0 || !haystack.as_bytes()[i - 1].is_ascii_alphanumeric();
        let after = i + word.len();
        let after_ok =
            after >= haystack.len() || !haystack.as_bytes()[after].is_ascii_alphanumeric();
        before_ok && after_ok
    })
}

fn redact_key_values(text: &str) -> String {
    const KEYS: [&str; 6] = ["password", "passwd", "pwd", "pass", "secret", "token"];
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let mut matched = false;
        for key in KEYS {
            if lower[i..].starts_with(key) {
                let after = i + key.len();
                let rest = &text[after..];
                let trimmed = rest.trim_start();
                if trimmed.starts_with(':') || trimmed.starts_with('=') {
                    let value_part = trimmed[1..].trim_start();
                    let value_len = value_part
                        .find(char::is_whitespace)
                        .unwrap_or(value_part.len());
                    if value_len > 0 {
                        out.push_str(&text[i..after]);
                        out.push_str(": [redacted]");
                        i = text.len() - value_part.len() + value_len;
                        matched = true;
                        break;
                    }
                }
            }
        }
        if !matched {
            let ch_len = text[i..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&text[i..i + ch_len]);
            i += ch_len;
        }
    }
    out
}

fn redact_url_userinfo(text: &str) -> String {
    // Node: /\/\/[^/\s:]+:[^/\s@]+@/g -> //[redacted]@
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find("//") {
        let after = &rest[pos + 2..];
        let user_end = after.find(|c: char| c == ':' || c == '/' || c.is_whitespace());
        let mut done = false;
        if let Some(ue) = user_end
            && ue > 0
            && after.as_bytes()[ue] == b':'
        {
            let pass_part = &after[ue + 1..];
            if let Some(at) = pass_part.find('@')
                && at > 0
                && !pass_part[..at].contains(|c: char| c == '/' || c.is_whitespace())
            {
                out.push_str(&rest[..pos]);
                out.push_str("//[redacted]@");
                rest = &pass_part[at + 1..];
                done = true;
            }
        }
        if !done {
            out.push_str(&rest[..pos + 2]);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn redact_authorization(text: &str) -> String {
    // Node: /(authorization:\s*)\S+/gi -> $1[redacted]
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if lower[i..].starts_with("authorization:") {
            let after = i + "authorization:".len();
            let rest = &text[after..];
            let spaces = rest.len() - rest.trim_start().len();
            let value = &rest[spaces..];
            let value_len = value.find(char::is_whitespace).unwrap_or(value.len());
            if value_len > 0 {
                out.push_str(&text[i..after + spaces]);
                out.push_str("[redacted]");
                i = after + spaces + value_len;
                continue;
            }
        }
        let ch_len = text[i..].chars().next().map_or(1, char::len_utf8);
        out.push_str(&text[i..i + ch_len]);
        i += ch_len;
    }
    out
}

/// Node parsePort: digits only, 1..=65535, else null.
#[must_use]
pub fn parse_smtp_port(value: Option<&str>) -> Option<u16> {
    let v = value?.trim();
    if v.is_empty() || !v.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    v.parse::<u32>()
        .ok()
        .filter(|p| (1..=65535).contains(p))
        .map(|p| p as u16)
}

/// Landing slug: ^[a-z0-9-]+$ (Node validateSlug).
pub fn validate_landing_slug(slug: &str) -> Result<(), SettingsError> {
    if slug.is_empty()
        || !slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(SettingsError::InvalidSlug);
    }
    Ok(())
}

/// Landing create gate: title (trimmed) + slug required, slug shape.
pub fn validate_landing_create(
    title: Option<&str>,
    slug: Option<&str>,
) -> Result<(), SettingsError> {
    let (Some(title), Some(slug)) = (title, slug) else {
        return Err(SettingsError::TitleSlugRequired);
    };
    if title.trim().is_empty() || slug.is_empty() {
        return Err(SettingsError::TitleSlugRequired);
    }
    validate_landing_slug(slug)
}

/// Block-settings numeric minimums (Node DTO @Min(1) fields;
/// codCeiling.maxAmount @Min(0)).
pub fn validate_block_minimum(
    field: &'static str,
    value: f64,
    min: i64,
) -> Result<(), SettingsError> {
    if value < min as f64 {
        return Err(SettingsError::BelowMinimum { field, min });
    }
    Ok(())
}

/// WP companion order-restriction mode allowlist.
pub fn validate_wp_mode(mode: &str) -> Result<(), SettingsError> {
    if mode == "global" || mode == "site_only" {
        Ok(())
    } else {
        Err(SettingsError::NotInAllowlist {
            field: "mode",
            allowed: "global, site_only",
        })
    }
}
