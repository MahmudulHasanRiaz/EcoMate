//! Signup pure rules + DTO validation (Node signup-slug.ts,
//! signup-phone.ts, signup-disposable.ts, dto/*, and the
//! direct-purchase basket maths in integer poisha).

use serde_json::{Map, Value};

use crate::error::ApiError;
use ecomate_core::error::HttpError;
use ecomate_domain::tenancy::RESERVED_SLUGS;

/// 400 helper.
pub fn bad(msg: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(msg))
}

/// Node normaliseSlug: trim + lowercase.
pub fn normalise_slug(input: &str) -> String {
    input.trim().to_lowercase()
}

/// Slug verdict mirroring Node validateSlug.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlugVerdict {
    Ok(String),
    InvalidFormat,
    Reserved,
}

/// Node SLUG_PATTERN: 3–30, [a-z0-9] ends, hyphens inside.
/// Reserved list includes ecomate-support (domain-config list;
/// ecomate_domain's copy predates it).
pub fn validate_slug(raw: &str) -> SlugVerdict {
    let slug = normalise_slug(raw);
    let bytes = slug.as_bytes();
    let shape_ok = (3..=30).contains(&slug.len())
        && bytes
            .first()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
    if !shape_ok {
        return SlugVerdict::InvalidFormat;
    }
    if RESERVED_SLUGS.contains(&slug.as_str()) || slug == "ecomate-support" {
        return SlugVerdict::Reserved;
    }
    SlugVerdict::Ok(slug)
}

/// Node message for a failed slug verdict.
pub fn slug_message(v: &SlugVerdict) -> Option<&'static str> {
    match v {
        SlugVerdict::Ok(_) => None,
        SlugVerdict::InvalidFormat => Some(
            "Slug must be 3–30 characters: lowercase letters, numbers or hyphens, starting and ending with a letter or number.",
        ),
        SlugVerdict::Reserved => Some("This slug is reserved"),
    }
}

/// Verification token shape: 64 hex chars (Node /^[0-9a-f]{64}$/i).
pub fn token_shape_ok(raw: &str) -> bool {
    let t = raw.trim();
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Availability answer for locally-decidable slugs (no DB).
pub fn local_availability(raw: &str) -> Option<(String, &'static str)> {
    let slug = normalise_slug(raw);
    if raw.len() > 100 {
        return Some((slug, "invalid-format"));
    }
    match validate_slug(raw) {
        SlugVerdict::InvalidFormat => Some((slug, "invalid-format")),
        SlugVerdict::Reserved => Some((slug, "reserved")),
        SlugVerdict::Ok(_) => None,
    }
}

/// Common written forms of the same phone (signup-phone.ts).
pub fn phone_variants(raw: Option<&str>) -> Vec<String> {
    // Bangla digits (০১৭…) fold to ASCII so variants match stored forms.
    let folded = ecomate_core::phone::fold_bangla_digits(raw.unwrap_or_default());
    let trimmed = folded.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let digits: String = trimmed.chars().filter(char::is_ascii_digit).collect();
    if digits.len() < 7 {
        return vec![trimmed.to_string()];
    }
    let mut variants: Vec<String> = Vec::new();
    let mut add = |v: String| {
        if !variants.contains(&v) {
            variants.push(v);
        }
    };
    add(trimmed.to_string());
    add(digits.clone());
    if digits.starts_with("880") && digits.len() >= 12 {
        let local = &digits[3..];
        add(format!("+{digits}"));
        add(local.to_string());
        if local.starts_with('1') {
            add(format!("0{local}"));
        }
    } else if let Some(local) = digits.strip_prefix('0') {
        add(format!("+880{local}"));
        add(format!("880{local}"));
        add(local.to_string());
    } else if digits.starts_with('1') && digits.len() == 10 {
        add(format!("0{digits}"));
        add(format!("+880{digits}"));
        add(format!("880{digits}"));
    } else {
        add(format!("+{digits}"));
    }
    variants
}

/// Canonical stored phone form (signup-phone.ts normalizePhone).
pub fn normalize_phone(raw: Option<&str>) -> Option<String> {
    let variants = phone_variants(raw);
    if variants.is_empty() {
        return None;
    }
    if let Some(intl) = variants
        .iter()
        .find(|v| v.len() >= 8 && v.starts_with('+') && v[1..].bytes().all(|b| b.is_ascii_digit()))
    {
        return Some(intl.clone());
    }
    let digits: String = ecomate_core::phone::fold_bangla_digits(raw.unwrap_or_default())
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    if digits.is_empty() {
        None
    } else {
        Some(format!("+{digits}"))
    }
}

const BUILTIN_DISPOSABLE_DOMAINS: [&str; 30] = [
    "10minutemail.com",
    "20minutemail.com",
    "33mail.com",
    "dispostable.com",
    "fakeinbox.com",
    "getairmail.com",
    "getnada.com",
    "guerrillamail.com",
    "guerrillamail.info",
    "guerrillamail.net",
    "guerrillamail.org",
    "mailcatch.com",
    "maildrop.cc",
    "mailinator.com",
    "mailnesia.com",
    "mintemail.com",
    "mohmal.com",
    "sharklasers.com",
    "spam4.me",
    "spamgourmet.com",
    "temp-mail.org",
    "tempail.com",
    "tempmail.com",
    "tempmail.net",
    "tempmailo.com",
    "throwawaymail.com",
    "trashmail.com",
    "yopmail.com",
    "yopmail.fr",
    "yopmail.net",
];

/// Disposable-email check (signup-disposable.ts + env extras).
pub fn is_disposable_email(email: &str) -> bool {
    let domain = email
        .trim()
        .to_lowercase()
        .rsplit('@')
        .next()
        .unwrap_or_default()
        .to_string();
    if domain.is_empty() {
        return false;
    }
    let extra: Vec<String> = std::env::var("SIGNUP_DISPOSABLE_DOMAINS")
        .unwrap_or_default()
        .split(',')
        .map(|d| d.trim().to_lowercase())
        .filter(|d| !d.is_empty())
        .collect();
    BUILTIN_DISPOSABLE_DOMAINS
        .iter()
        .map(|s| s.to_string())
        .chain(extra)
        .any(|blocked| domain == blocked || domain.ends_with(&format!(".{blocked}")))
}

// ── DTO validation (class-validator messages) ──────────────────

fn body_object(body: &Value) -> Result<Map<String, Value>, ApiError> {
    body.as_object()
        .cloned()
        .ok_or_else(|| bad("request body must be an object"))
}

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// One module selection (SignupModuleDto after parse merge).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleSelection {
    /// Add-on id or slug as sent.
    pub id: String,
    /// Quantity 1..=100.
    pub quantity: i64,
}

fn validate_modules(obj: &Map<String, Value>, errors: &mut Vec<String>) -> Vec<ModuleSelection> {
    let Some(raw) = obj.get("modules") else {
        return Vec::new();
    };
    let Some(list) = raw.as_array() else {
        errors.push("modules must be an array".into());
        return Vec::new();
    };
    if list.len() > 50 {
        errors.push("modules must contain no more than 50 elements".into());
    }
    let mut out = Vec::new();
    for entry in list {
        let Some(entry) = entry.as_object() else {
            errors.push("each value in modules must be an object".into());
            continue;
        };
        let id = match entry.get("id").and_then(Value::as_str) {
            Some(s) if (1..=100).contains(&js_len(s)) => s.to_string(),
            Some(_) => {
                errors.push("id must be longer than or equal to 1 characters".into());
                continue;
            }
            None => {
                errors.push("id must be a string".into());
                continue;
            }
        };
        let quantity = match entry.get("quantity") {
            None => 1,
            Some(q) => match q.as_i64().filter(|n| q.as_f64() == Some(*n as f64)) {
                Some(n) if (1..=100).contains(&n) => n,
                _ => {
                    errors.push("quantity must not be greater than 100".into());
                    continue;
                }
            },
        };
        out.push(ModuleSelection { id, quantity });
    }
    out
}

/// parseModuleSelections: trim ids, merge duplicates (cap 100).
pub fn parse_module_selections(raw: &[ModuleSelection]) -> Result<Vec<ModuleSelection>, ApiError> {
    let mut merged: Vec<ModuleSelection> = Vec::new();
    for entry in raw {
        let id = entry.id.trim().to_string();
        if id.is_empty() {
            return Err(bad("Each module needs an id"));
        }
        if !(1..=100).contains(&entry.quantity) {
            return Err(bad("Module quantity must be between 1 and 100"));
        }
        if let Some(existing) = merged.iter_mut().find(|m| m.id == id) {
            existing.quantity = (existing.quantity + entry.quantity).min(100);
        } else {
            merged.push(ModuleSelection {
                id,
                quantity: entry.quantity,
            });
        }
    }
    Ok(merged)
}

/// CreateSignupDto, validated.
pub struct CreateSignup {
    /// Store name (untrimmed; service trims).
    pub tenant_name: String,
    /// Slug as sent (DTO pattern is lowercase-only).
    pub slug: String,
    /// Owner email as sent.
    pub owner_email: String,
    /// Owner phone as sent.
    pub owner_phone: Option<String>,
    /// Plaintext password (hashed immediately, never logged).
    pub password: String,
    /// Turnstile token.
    pub captcha_token: Option<String>,
    /// Honeypot.
    pub website: Option<String>,
    /// trial | purchase.
    pub intent: Option<String>,
    /// Chosen plan slug.
    pub plan_slug: Option<String>,
    /// 1 | 12 | 24.
    pub billing_months: Option<i64>,
    /// Module selections.
    pub modules: Vec<ModuleSelection>,
    /// Coupon code as sent.
    pub coupon_code: Option<String>,
}

/// Validate CreateSignupDto.
pub fn validate_create(body: &Value) -> Result<CreateSignup, ApiError> {
    let obj = body_object(body)?;
    let mut errors: Vec<String> = Vec::new();
    let req_string = |obj: &Map<String, Value>, field: &str, errors: &mut Vec<String>| -> String {
        match obj.get(field).and_then(Value::as_str) {
            Some(s) => s.to_string(),
            None => {
                errors.push(format!("{field} must be a string"));
                String::new()
            }
        }
    };
    let tenant_name = req_string(&obj, "tenantName", &mut errors);
    if !(2..=80).contains(&js_len(&tenant_name)) && !tenant_name.is_empty() {
        errors.push(
            "tenantName must be longer than or equal to 2 and shorter than or equal to 80 characters"
                .into(),
        );
    }
    let slug = req_string(&obj, "slug", &mut errors);
    // DTO pattern is raw lowercase-only (service normalises after).
    let slug_pattern_ok = (3..=30).contains(&slug.len())
        && slug
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && slug
            .bytes()
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !slug.is_empty() && !slug_pattern_ok {
        errors.push(
            "slug must be 3–30 lowercase letters, numbers or hyphens (no leading/trailing hyphen)"
                .into(),
        );
    }
    let owner_email = req_string(&obj, "ownerEmail", &mut errors);
    if !owner_email.is_empty()
        && (!crate::settings::dto::is_email(&owner_email) || js_len(&owner_email) > 254)
    {
        errors.push("ownerEmail must be an email".into());
    }
    let owner_phone = match obj.get("ownerPhone") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s) if js_len(s) <= 30 => Some(s.to_string()),
            Some(_) => {
                errors.push("ownerPhone must be shorter than or equal to 30 characters".into());
                None
            }
            None => {
                errors.push("ownerPhone must be a string".into());
                None
            }
        },
    };
    let password = req_string(&obj, "password", &mut errors);
    if !password.is_empty() && !(12..=72).contains(&js_len(&password)) {
        errors.push(
            "password must be longer than or equal to 12 and shorter than or equal to 72 characters"
                .into(),
        );
    }
    let opt_string =
        |field: &str, max: Option<usize>, errors: &mut Vec<String>| match obj.get(field) {
            None => None,
            Some(v) => match v.as_str() {
                Some(s) if max.is_none_or(|m| js_len(s) <= m) => Some(s.to_string()),
                Some(_) => {
                    errors.push(format!("{field} is too long"));
                    None
                }
                None => {
                    errors.push(format!("{field} must be a string"));
                    None
                }
            },
        };
    let captcha_token = opt_string("captchaToken", None, &mut errors);
    let website = opt_string("website", None, &mut errors);
    match obj.get("acceptTerms") {
        Some(Value::Bool(true)) => {}
        Some(Value::Bool(false)) => errors.push("You must accept the terms".into()),
        _ => errors.push("acceptTerms must be a boolean value".into()),
    }
    let intent = match obj.get("intent") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s @ ("trial" | "purchase")) => Some(s.to_string()),
            _ => {
                errors.push("intent must be one of the following values: trial, purchase".into());
                None
            }
        },
    };
    let plan_slug = opt_string("planSlug", Some(100), &mut errors);
    let billing_months = match obj.get("billingMonths") {
        None => None,
        Some(v) => match v.as_i64().filter(|n| v.as_f64() == Some(*n as f64)) {
            Some(n @ (1 | 12 | 24)) => Some(n),
            _ => {
                errors.push("billingMonths must be one of the following values: 1, 12, 24".into());
                None
            }
        },
    };
    let modules = validate_modules(&obj, &mut errors);
    let coupon_code = opt_string("couponCode", Some(64), &mut errors);
    if errors.is_empty() {
        Ok(CreateSignup {
            tenant_name,
            slug,
            owner_email,
            owner_phone,
            password,
            captcha_token,
            website,
            intent,
            plan_slug,
            billing_months,
            modules,
            coupon_code,
        })
    } else {
        Err(ApiError(HttpError::validation(errors)))
    }
}

/// ResendVerificationDto, validated.
pub struct Resend {
    /// Email as sent.
    pub email: String,
    /// Turnstile token.
    pub captcha_token: Option<String>,
    /// Honeypot.
    pub website: Option<String>,
}

/// Validate ResendVerificationDto.
pub fn validate_resend(body: &Value) -> Result<Resend, ApiError> {
    let obj = body_object(body)?;
    let mut errors: Vec<String> = Vec::new();
    let email = match obj.get("email").and_then(Value::as_str) {
        Some(s) if crate::settings::dto::is_email(s) && js_len(s) <= 254 => s.to_string(),
        Some(_) => {
            errors.push("email must be an email".into());
            String::new()
        }
        None => {
            errors.push("email must be a string".into());
            String::new()
        }
    };
    let mut opt = |field: &str| match obj.get(field) {
        None => None,
        Some(v) => match v.as_str() {
            Some(s) => Some(s.to_string()),
            None => {
                errors.push(format!("{field} must be a string"));
                None
            }
        },
    };
    let captcha_token = opt("captchaToken");
    let website = opt("website");
    if errors.is_empty() {
        Ok(Resend {
            email,
            captcha_token,
            website,
        })
    } else {
        Err(ApiError(HttpError::validation(errors)))
    }
}

/// ValidateCouponDto, validated.
pub struct ValidateCoupon {
    /// Coupon code as sent.
    pub code: String,
    /// Plan slug.
    pub plan_slug: String,
    /// 1 | 12 | 24.
    pub billing_months: Option<i64>,
    /// Module selections.
    pub modules: Vec<ModuleSelection>,
}

/// Validate ValidateCouponDto.
pub fn validate_coupon(body: &Value) -> Result<ValidateCoupon, ApiError> {
    let obj = body_object(body)?;
    let mut errors: Vec<String> = Vec::new();
    let code = match obj.get("code").and_then(Value::as_str) {
        Some(s) if (1..=64).contains(&js_len(s)) => s.to_string(),
        Some(_) => {
            errors.push(
                "code must be longer than or equal to 1 and shorter than or equal to 64 characters"
                    .into(),
            );
            String::new()
        }
        None => {
            errors.push("code must be a string".into());
            String::new()
        }
    };
    let plan_slug = match obj.get("planSlug").and_then(Value::as_str) {
        Some(s) if js_len(s) <= 100 => s.to_string(),
        Some(_) => {
            errors.push("planSlug must be shorter than or equal to 100 characters".into());
            String::new()
        }
        None => {
            errors.push("planSlug must be a string".into());
            String::new()
        }
    };
    let billing_months = match obj.get("billingMonths") {
        None => None,
        Some(v) => match v.as_i64().filter(|n| v.as_f64() == Some(*n as f64)) {
            Some(n @ (1 | 12 | 24)) => Some(n),
            _ => {
                errors.push("billingMonths must be one of the following values: 1, 12, 24".into());
                None
            }
        },
    };
    let modules = validate_modules(&obj, &mut errors);
    if errors.is_empty() {
        Ok(ValidateCoupon {
            code,
            plan_slug,
            billing_months,
            modules,
        })
    } else {
        Err(ApiError(HttpError::validation(errors)))
    }
}

/// RetryProvisioningDto token (64 hex).
pub fn validate_retry(body: &Value) -> Result<String, ApiError> {
    let obj = body_object(body)?;
    match obj.get("token").and_then(Value::as_str) {
        Some(s) if token_shape_ok(s) && s.trim() == s => Ok(s.to_string()),
        _ => Err(ApiError(HttpError::validation(vec![
            "token must match /^[0-9a-f]+$/i regular expression".into(),
        ]))),
    }
}

// ── Money: integer poisha, exact (Node round2 semantics) ───────

/// Parse a decimal text (Decimal ::text) to poisha, HALF_UP
/// beyond 2dp. None on malformed.
pub fn parse_poisha(text: &str) -> Option<i128> {
    let t = text.trim();
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => (-1i128, r),
        None => (1i128, t.strip_prefix('+').unwrap_or(t)),
    };
    let (int_part, frac_part) = match rest.split_once('.') {
        Some((i, f)) => (i, f),
        None => (rest, ""),
    };
    if int_part.is_empty() && frac_part.is_empty() {
        return None;
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole: i128 = if int_part.is_empty() {
        0
    } else {
        int_part.parse().ok()?
    };
    let mut digits: Vec<u8> = frac_part.bytes().collect();
    while digits.len() < 3 {
        digits.push(b'0');
    }
    let mut cents = (digits[0] - b'0') as i128 * 10 + (digits[1] - b'0') as i128;
    if digits[2] >= b'5' {
        cents += 1;
    }
    Some(sign * (whole * 100 + cents))
}

/// Poisha -> JSON number value (Node Number round2 output).
pub fn poisha_number(poisha: i128) -> Value {
    let text = format!("{}.{:02}", poisha / 100, (poisha % 100).abs());
    let text = if poisha < 0 && poisha / 100 == 0 {
        format!("-{text}")
    } else {
        text
    };
    text.parse::<f64>()
        .ok()
        .and_then(serde_json::Number::from_f64)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

/// Exact rational division rounded half-up (Node Math.round for
/// non-negative money): round(numerator / denominator).
pub fn div_half_up(numerator: i128, denominator: i128) -> i128 {
    if denominator <= 0 {
        return 0;
    }
    let q = numerator.div_euclid(denominator);
    let r = numerator.rem_euclid(denominator);
    if 2 * r >= denominator { q + 1 } else { q }
}

/// Free months for advance billing (12->1, 24->2).
pub fn advance_free_months(billing_months: i64) -> i64 {
    match billing_months {
        12 => 1,
        24 => 2,
        _ => 0,
    }
}

/// Interval length in months (CUSTOM via days/30, JS Math.round).
pub fn interval_months(interval: &str, interval_days: Option<i64>) -> i64 {
    match interval {
        "YEARLY" => 12,
        "CUSTOM" => {
            let days = interval_days.unwrap_or(30) as f64;
            ((days / 30.0).round() as i64).max(1)
        }
        _ => 1,
    }
}

/// Recurring charge in poisha: (gross, advance_discount).
/// Node: monthly = price/intervalMonths; gross =
/// round2(monthly*qty*billing); discount likewise with free
/// months. Exact rational form.
pub fn recurring_charge_poisha(
    price_poisha: i128,
    interval: &str,
    interval_days: Option<i64>,
    quantity: i64,
    billing_months: i64,
) -> (i128, i128) {
    let months = interval_months(interval, interval_days) as i128;
    let gross = div_half_up(
        price_poisha * quantity as i128 * billing_months as i128,
        months,
    );
    let discount = div_half_up(
        price_poisha * quantity as i128 * advance_free_months(billing_months) as i128,
        months,
    );
    (gross, discount)
}

/// Coupon discount in poisha, capped at amount (Node
/// couponDiscountFor; PERCENT value is a percent decimal text).
pub fn coupon_discount_poisha(coupon_type: &str, value_text: &str, amount: i128) -> i128 {
    if coupon_type == "PERCENT" {
        // value may carry >2dp; scale by 10^4 for exactness.
        let scaled = parse_scaled(value_text, 4).unwrap_or(0);
        let discount = div_half_up(amount * scaled, 100 * 10_000);
        discount.min(amount)
    } else {
        parse_poisha(value_text).unwrap_or(0).min(amount)
    }
}

/// Parse decimal text scaled by 10^scale, HALF_UP beyond.
pub fn parse_scaled(text: &str, scale: u32) -> Option<i128> {
    let t = text.trim();
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => (-1i128, r),
        None => (1i128, t.strip_prefix('+').unwrap_or(t)),
    };
    let (int_part, frac_part) = match rest.split_once('.') {
        Some((i, f)) => (i, f),
        None => (rest, ""),
    };
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
        || (int_part.is_empty() && frac_part.is_empty())
    {
        return None;
    }
    let whole: i128 = if int_part.is_empty() {
        0
    } else {
        int_part.parse().ok()?
    };
    let factor = 10i128.pow(scale);
    let mut digits: Vec<u8> = frac_part.bytes().collect();
    let round_up = digits.get(scale as usize).is_some_and(|d| *d >= b'5');
    digits.truncate(scale as usize);
    while digits.len() < scale as usize {
        digits.push(b'0');
    }
    let frac: i128 = String::from_utf8(digits).ok()?.parse().unwrap_or(0);
    Some(sign * (whole * factor + frac + i128::from(round_up)))
}

/// Only Unified Inbox / POS are sold in quantity
/// (direct-purchase isQuantityModule).
pub fn is_quantity_module(slug: &str, features: &Value) -> bool {
    let slug = slug.to_lowercase();
    if slug == "admin-unified-inbox"
        || slug.starts_with("inbox-")
        || slug == "pos-system"
        || slug.starts_with("pos-")
        || slug == "pos"
    {
        return true;
    }
    features
        .as_array()
        .map(|list| {
            list.iter().filter_map(Value::as_str).any(|key| {
                key == "admin_unified_inbox"
                    || key.starts_with("inbox_")
                    || key == "pos_system"
                    || key.starts_with("pos_")
            })
        })
        .unwrap_or(false)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert_eq!(
            validate_slug(" My-Shop "),
            SlugVerdict::Ok("my-shop".into())
        );
        assert_eq!(validate_slug("ab"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("-abc"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("abc-"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("a_b"), SlugVerdict::InvalidFormat);
        assert_eq!(validate_slug("admin"), SlugVerdict::Reserved);
        assert_eq!(validate_slug("ecomate-support"), SlugVerdict::Reserved);
    }

    #[test]
    fn token_and_local_availability() {
        assert!(token_shape_ok(&"a".repeat(64)));
        assert!(!token_shape_ok("xyz"));
        assert_eq!(
            local_availability("admin"),
            Some(("admin".to_string(), "reserved"))
        );
        assert_eq!(local_availability("good-shop"), None);
    }

    #[test]
    fn phone_and_money() {
        assert_eq!(
            normalize_phone(Some("01700-000000")).as_deref(),
            Some("+8801700000000")
        );
        assert!(phone_variants(Some("+8801700000000")).contains(&"01700000000".to_string()));
        assert_eq!(
            normalize_phone(Some("০১৭০০-০০০০০০")).as_deref(),
            Some("+8801700000000")
        );
        assert!(phone_variants(Some("০১৭০০০০০০০০")).contains(&"+8801700000000".to_string()));
        assert_eq!(parse_poisha("123.405"), Some(12341));
        assert_eq!(parse_poisha("0.01"), Some(1));
        assert_eq!(
            recurring_charge_poisha(120000, "YEARLY", None, 1, 12),
            (120000, 10000)
        );
        assert_eq!(coupon_discount_poisha("PERCENT", "10", 10000), 1000);
        assert_eq!(coupon_discount_poisha("FIXED", "999.00", 5000), 5000);
    }
}
