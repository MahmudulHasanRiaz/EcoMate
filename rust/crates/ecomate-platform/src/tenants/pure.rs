//! Pure tenants rules: DTO validation (Node class-validator shapes),
//! domain config (Node config/domain-config.service.ts getConfig
//! subset), exact money (integer poisha), billing dates, SHA-256 /
//! HMAC for the domain probe. No I/O here; unit-tested below.

use serde_json::Value;
use uuid::Uuid;

use super::dto::TENANT_STATUSES;

/// Node RESERVED_SLUGS (domain-config.service.ts).
pub const RESERVED_SLUGS: [&str; 14] = [
    "www",
    "api",
    "saas",
    "console",
    "admin",
    "app",
    "status",
    "docs",
    "mail",
    "webhooks",
    "cname",
    "support",
    "ecomate-support",
    "blog",
];

/// Parse a JSON body; empty body = `{}` (Node @Body() on no-body
/// POSTs yields undefined dto fields). Err = 400 message.
pub fn parse_body(bytes: &[u8]) -> Result<Value, String> {
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Value::Object(serde_json::Map::new()));
    }
    match serde_json::from_slice::<Value>(bytes) {
        Ok(v @ Value::Object(_)) => Ok(v),
        Ok(_) => Err("Request body must be a JSON object".to_string()),
        Err(_) => Err("Request body must be valid JSON".to_string()),
    }
}

fn str_field<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key).and_then(Value::as_str)
}

/// Integer field exactly (class-validator @IsInt): JSON number with
/// no fraction. `None` = absent/null; Err = present but not int.
pub fn int_field(body: &Value, key: &str) -> Result<Option<i64>, String> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_i64()
            .map(Some)
            .ok_or_else(|| format!("{key} must be an integer number")),
    }
}

/// CreateTenantDto, validated. ownerPassword (when present) is
/// carried only to the synchronous provisioning run; it is never
/// stored, logged, or returned.
#[derive(Debug)]
pub struct CreateTenant {
    pub slug: String,
    pub name: String,
    pub owner_email: String,
    pub owner_phone: Option<String>,
    pub plan_version_id: Option<Uuid>,
    pub trial_days: Option<i64>,
    pub owner_password: Option<String>,
    /// Operator confirmed the owner email already has a central
    /// account: link it, never set/change its password here.
    pub owner_existing_account: bool,
}

/// Slug regex ^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$ (3-30 chars).
pub fn slug_shape_ok(slug: &str) -> bool {
    let b = slug.as_bytes();
    (3..=30).contains(&b.len())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        && b.first().is_some_and(|c| *c != b'-')
        && b.last().is_some_and(|c| *c != b'-')
}

/// Minimal @IsEmail shape: one @, non-empty local, dotted domain.
pub fn email_shape_ok(email: &str) -> bool {
    let mut parts = email.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !local.is_empty()
        && !email.contains(char::is_whitespace)
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && domain.split('.').all(|l| !l.is_empty())
}

pub fn validate_create(body: &Value) -> Result<CreateTenant, String> {
    let slug_raw = str_field(body, "slug").ok_or("slug must be a string")?;
    // Node DTO regex runs on the raw value, then service trims/lowers.
    if !slug_shape_ok(slug_raw) {
        return Err(
            "slug must be 3–30 lowercase letters, numbers or hyphens, starting and ending with a letter or number"
                .to_string(),
        );
    }
    let name = str_field(body, "name").ok_or("name must be a string")?;
    if name.chars().count() < 2 {
        return Err("name must be longer than or equal to 2 characters".to_string());
    }
    let owner_email = str_field(body, "ownerEmail").ok_or("ownerEmail must be an email")?;
    if !email_shape_ok(owner_email) {
        return Err("ownerEmail must be an email".to_string());
    }
    let owner_phone = match body.get("ownerPhone") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_str().ok_or("ownerPhone must be a string")?.to_string()),
    };
    let plan_version_id = match body.get("planVersionId") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_str()
                .and_then(|s| s.parse::<Uuid>().ok())
                .ok_or("planVersionId must be a UUID")?,
        ),
    };
    let trial_days = int_field(body, "trialDays")?;
    if let Some(d) = trial_days
        && !(1..=365).contains(&d)
    {
        return Err("trialDays must not be less than 1 and not greater than 365".to_string());
    }
    let owner_password = match body.get("ownerPassword") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let pw = v.as_str().ok_or("ownerPassword must be a string")?;
            if !(8..=72).contains(&pw.chars().count()) {
                return Err(
                    "ownerPassword must be longer than or equal to 8 and shorter than or equal to 72 characters"
                        .to_string(),
                );
            }
            Some(pw.to_string())
        }
    };
    let owner_existing_account = match body.get("ownerExistingAccount") {
        None | Some(Value::Null) => false,
        Some(v) => v
            .as_bool()
            .ok_or("ownerExistingAccount must be a boolean")?,
    };
    if owner_existing_account && owner_password.is_some() {
        return Err(
            "ownerPassword must not be sent for an existing account; its password is never changed here"
                .to_string(),
        );
    }
    Ok(CreateTenant {
        slug: slug_raw.trim().to_lowercase(),
        name: name.to_string(),
        owner_email: owner_email.trim().to_lowercase(),
        owner_phone,
        plan_version_id,
        trial_days,
        owner_password,
        owner_existing_account,
    })
}

/// CorrectOwnerEmailDto: new owner email + optional password set
/// in the same audited action (never stored/logged/returned).
#[derive(Debug)]
pub struct CorrectOwnerEmail {
    pub owner_email: String,
    pub owner_password: Option<String>,
}

pub fn validate_correct_owner_email(body: &Value) -> Result<CorrectOwnerEmail, String> {
    let owner_email = str_field(body, "ownerEmail").ok_or("ownerEmail must be an email")?;
    if !email_shape_ok(owner_email.trim()) {
        return Err("ownerEmail must be an email".to_string());
    }
    let owner_password = match body.get("ownerPassword") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let pw = v.as_str().ok_or("ownerPassword must be a string")?;
            if !(8..=72).contains(&pw.chars().count()) {
                return Err(
                    "ownerPassword must be longer than or equal to 8 and shorter than or equal to 72 characters"
                        .to_string(),
                );
            }
            Some(pw.to_string())
        }
    };
    Ok(CorrectOwnerEmail {
        owner_email: owner_email.trim().to_lowercase(),
        owner_password,
    })
}

/// UpdateTenantStatusDto.
pub fn validate_status(body: &Value) -> Result<(String, Option<String>), String> {
    let status = str_field(body, "status").unwrap_or_default();
    if !TENANT_STATUSES.contains(&status) {
        return Err(format!(
            "status must be one of the following values: {}",
            TENANT_STATUSES.join(", ")
        ));
    }
    let reason = match body.get("reason") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_str().ok_or("reason must be a string")?.to_string()),
    };
    Ok((status.to_string(), reason))
}

/// ExtendTrialDto days 1..=365.
pub fn validate_extend_trial(body: &Value) -> Result<i64, String> {
    let days = int_field(body, "days")?.ok_or("days must be an integer number")?;
    if !(1..=365).contains(&days) {
        return Err("days must not be less than 1 and not greater than 365".to_string());
    }
    Ok(days)
}

/// UpdateTenantMediaRetentionDto: absent/null clears; else 30..=3650.
pub fn validate_media_retention(body: &Value) -> Result<Option<i64>, String> {
    let days = int_field(body, "mediaRetentionDays")?;
    if let Some(d) = days
        && !(30..=3650).contains(&d)
    {
        return Err(
            "mediaRetentionDays must not be less than 30 and not greater than 3650".to_string(),
        );
    }
    Ok(days)
}

/// CancelTenantDto atPeriodEnd (default true).
pub fn validate_cancel(body: &Value) -> Result<bool, String> {
    match body.get("atPeriodEnd") {
        None | Some(Value::Null) => Ok(true),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| "atPeriodEnd must be a boolean value".to_string()),
    }
}

/// ChangePlanDto.
#[derive(Debug)]
pub struct ChangePlan {
    pub plan_version_id: Uuid,
    pub effective_at: String,
    pub keep_add_on_ids: Option<Vec<Uuid>>,
    pub coupon_code: Option<String>,
}

pub fn validate_change_plan(body: &Value) -> Result<ChangePlan, String> {
    let plan_version_id = str_field(body, "planVersionId")
        .and_then(|s| s.parse::<Uuid>().ok())
        .ok_or("planVersionId must be a UUID")?;
    let effective_at = match body.get("effectiveAt") {
        None | Some(Value::Null) => "immediate".to_string(),
        Some(v) => {
            let s = v.as_str().unwrap_or_default();
            if s != "immediate" && s != "next_period" {
                return Err(
                    "effectiveAt must be one of the following values: immediate, next_period"
                        .to_string(),
                );
            }
            s.to_string()
        }
    };
    let keep_add_on_ids = match body.get("keepAddOnIds") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            let mut ids = Vec::with_capacity(items.len());
            for item in items {
                ids.push(
                    item.as_str()
                        .and_then(|s| s.parse::<Uuid>().ok())
                        .ok_or("each value in keepAddOnIds must be a UUID")?,
                );
            }
            Some(ids)
        }
        Some(_) => return Err("keepAddOnIds must be an array".to_string()),
    };
    let coupon_code = match body.get("couponCode") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().ok_or("couponCode must be a string")?;
            if s.chars().count() > 30 {
                return Err("couponCode must be shorter than or equal to 30 characters".to_string());
            }
            Some(s.to_string())
        }
    };
    Ok(ChangePlan {
        plan_version_id,
        effective_at,
        keep_add_on_ids,
        coupon_code,
    })
}

/// AddDomainDto (host regex is lower-case only, Node exact).
#[derive(Debug)]
pub struct AddDomain {
    pub host: String,
    pub domain_type: Option<String>,
    pub purpose: Option<String>,
}

/// DTO host regex ^[a-z0-9](?:[a-z0-9.-]{1,251}[a-z0-9])$
pub fn dto_host_shape_ok(host: &str) -> bool {
    let b = host.as_bytes();
    (3..=253).contains(&b.len())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'.' || *c == b'-')
        && b.first().is_some_and(|c| c.is_ascii_alphanumeric())
        && b.last().is_some_and(|c| c.is_ascii_alphanumeric())
}

pub fn validate_add_domain(body: &Value) -> Result<AddDomain, String> {
    let host = str_field(body, "host").ok_or("host must be a valid lower-case hostname")?;
    if !dto_host_shape_ok(host) {
        return Err("host must be a valid lower-case hostname".to_string());
    }
    let domain_type = match body.get("type") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().unwrap_or_default();
            if s != "SUBDOMAIN" && s != "CUSTOM" {
                return Err(
                    "type must be one of the following values: SUBDOMAIN, CUSTOM".to_string(),
                );
            }
            Some(s.to_string())
        }
    };
    let purpose = match body.get("purpose") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str().unwrap_or_default();
            if !["MAIN", "REDIRECT", "STANDARD"].contains(&s) {
                return Err(
                    "purpose must be one of the following values: MAIN, REDIRECT, STANDARD"
                        .to_string(),
                );
            }
            Some(s.to_string())
        }
    };
    Ok(AddDomain {
        host: host.to_string(),
        domain_type,
        purpose,
    })
}

/// SetRedirectDto enabled boolean (required).
pub fn validate_redirect(body: &Value) -> Result<bool, String> {
    body.get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| "enabled must be a boolean value".to_string())
}

// ── exact money: integer poisha ─────────────────────────────────

/// Decimal text -> poisha, HALF_UP at 2dp (Node text2). None on
/// malformed text.
pub fn parse_poisha(text: &str) -> Option<i128> {
    let t = text.trim();
    let (neg, rest) = match t.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, t.strip_prefix('+').unwrap_or(t)),
    };
    let (whole, frac) = match rest.split_once('.') {
        Some((w, f)) => (w, f),
        None => (rest, ""),
    };
    if whole.is_empty() && frac.is_empty() {
        return None;
    }
    if !whole.bytes().all(|b| b.is_ascii_digit()) || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let whole_val: i128 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let mut cents: i128 = frac
        .bytes()
        .take(2)
        .fold(0i128, |acc, b| acc * 10 + i128::from(b - b'0'));
    if frac.len() == 1 {
        cents *= 10;
    }
    if frac.len() > 2 && frac.as_bytes()[2] >= b'5' {
        cents += 1;
    }
    let total = whole_val * 100 + cents;
    Some(if neg { -total } else { total })
}

/// Poisha -> "123.45" text (Node text2).
pub fn fmt_poisha(poisha: i128) -> String {
    let sign = if poisha < 0 { "-" } else { "" };
    let abs = poisha.abs();
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

/// HALF_UP(numerator / denominator) for non-negative numerator.
pub fn div_half_up(numerator: i128, denominator: i128) -> i128 {
    if denominator <= 0 {
        return 0;
    }
    (numerator * 2 + denominator) / (denominator * 2)
}

/// Proration credit poisha: oldPrice x unused/total, HALF_UP once.
pub fn proration_poisha(old_price_text: &str, unused_days: i64, total_days: i64) -> i128 {
    let old = parse_poisha(old_price_text).unwrap_or(0);
    div_half_up(old * i128::from(unused_days), i128::from(total_days.max(1)))
}

/// Coupon discount poisha, capped at subtotal (Node exact).
pub fn coupon_discount_poisha(coupon_type: &str, value_text: &str, subtotal: i128) -> i128 {
    let raw = if coupon_type == "PERCENT" {
        // value may carry decimals: exact rational value/100.
        let (num, scale) = decimal_rational(value_text);
        div_half_up(subtotal * num, 100 * 10i128.pow(scale))
    } else {
        parse_poisha(value_text).unwrap_or(0)
    };
    raw.min(subtotal)
}

/// Tax poisha: HALF_UP(taxable * ratePercent / 100); inclusive = 0.
pub fn tax_poisha(taxable: i128, rate_text: &str, inclusive: bool) -> i128 {
    if inclusive || taxable <= 0 {
        return 0;
    }
    let (num, scale) = decimal_rational(rate_text);
    if num <= 0 {
        return 0;
    }
    div_half_up(taxable * num, 100 * 10i128.pow(scale))
}

/// Exact (numerator, decimal scale) for plain decimal text.
pub fn decimal_rational(text: &str) -> (i128, u32) {
    let t = text.trim();
    let plain = if t.contains(['e', 'E']) {
        t.parse::<f64>()
            .map(|v| format!("{v:.10}"))
            .unwrap_or_else(|_| "0".to_string())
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

// ── time ────────────────────────────────────────────────────────

pub const DAY_MS: i64 = 86_400_000;

/// Now as unix millis.
pub fn now_ms() -> i64 {
    let n = time::OffsetDateTime::now_utc();
    n.unix_timestamp() * 1000 + i64::from(n.millisecond())
}

/// Unix millis -> ISO-8601 UTC millis text (Node Date JSON).
pub fn iso_ms(ms: i64) -> String {
    let dt = time::OffsetDateTime::from_unix_timestamp(ms.div_euclid(1000))
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.year(),
        u8::from(dt.month()),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        ms.rem_euclid(1000)
    )
}

/// Unix millis -> naive UTC wall text for timestamp(3) binds.
pub fn wall_ms(ms: i64) -> String {
    iso_ms(ms).trim_end_matches('Z').to_string()
}

/// wholeDaysBetween (billing-dates): floor, never negative.
pub fn whole_days_between(from_ms: i64, to_ms: i64) -> i64 {
    ((to_ms - from_ms).div_euclid(DAY_MS)).max(0)
}

/// addInterval (billing-dates): calendar months clamped, CUSTOM
/// days, ONE_TIME = start.
pub fn add_interval_ms(start_ms: i64, interval: &str, interval_days: Option<i64>) -> i64 {
    match interval {
        "ONE_TIME" => start_ms,
        "CUSTOM" => start_ms + interval_days.unwrap_or(30).max(1) * DAY_MS,
        _ => {
            let months: i64 = if interval == "YEARLY" { 12 } else { 1 };
            let dt = time::OffsetDateTime::from_unix_timestamp(start_ms.div_euclid(1000))
                .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
            let total_months =
                i64::from(dt.year()) * 12 + i64::from(u8::from(dt.month())) - 1 + months;
            let year = total_months.div_euclid(12);
            let month = (total_months.rem_euclid(12) + 1) as u8;
            let last_day = days_in_month(year, month);
            let day = dt.day().min(last_day);
            let date = time::Date::from_calendar_date(
                year as i32,
                time::Month::try_from(month).unwrap_or(time::Month::January),
                day,
            )
            .unwrap_or(dt.date());
            let out = time::OffsetDateTime::new_utc(date, dt.time());
            out.unix_timestamp() * 1000 + start_ms.rem_euclid(1000)
        }
    }
}

fn days_in_month(year: i64, month: u8) -> u8 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn create_validation() {
        let ok = validate_create(&json!({
            "slug": "shop-1", "name": "Shop", "ownerEmail": "a@b.com"
        }))
        .unwrap();
        assert_eq!(ok.slug, "shop-1");
        assert!(
            validate_create(&json!({"slug":"AB","name":"Shop","ownerEmail":"a@b.com"})).is_err()
        );
        assert!(
            validate_create(&json!({"slug":"shop","name":"S","ownerEmail":"a@b.com"})).is_err()
        );
        assert!(
            validate_create(&json!({"slug":"shop","name":"Shop","ownerEmail":"nope"})).is_err()
        );
        assert!(
            validate_create(
                &json!({"slug":"shop","name":"Shop","ownerEmail":"a@b.com","trialDays":0})
            )
            .is_err()
        );
        assert!(
            validate_create(
                &json!({"slug":"shop","name":"Shop","ownerEmail":"a@b.com","ownerPassword":"short"})
            )
            .is_err()
        );
        let with_pw = validate_create(
            &json!({"slug":"shop","name":"Shop","ownerEmail":"a@b.com","ownerPassword":"long-enough"}),
        )
        .unwrap();
        assert_eq!(with_pw.owner_password.as_deref(), Some("long-enough"));
        assert!(ok.owner_password.is_none());
        assert!(!ok.owner_existing_account);
        assert!(validate_create(&json!({"slug":"shop","name":"Shop","ownerEmail":"a@b.com","ownerExistingAccount":true,"ownerPassword":"long-enough"})).is_err());
        let existing = validate_create(&json!({"slug":"shop","name":"Shop","ownerEmail":"a@b.com","ownerExistingAccount":true})).unwrap();
        assert!(existing.owner_existing_account && existing.owner_password.is_none());
    }

    #[test]
    fn correct_owner_email_validation() {
        let ok = validate_correct_owner_email(
            &json!({"ownerEmail":"  EcomateBangladesh@Gmail.com ","ownerPassword":"long-enough"}),
        )
        .unwrap();
        assert_eq!(ok.owner_email, "ecomatebangladesh@gmail.com");
        assert!(validate_correct_owner_email(&json!({"ownerEmail":"nope"})).is_err());
        assert!(
            validate_correct_owner_email(&json!({"ownerEmail":"a@b.com","ownerPassword":"short"}))
                .is_err()
        );
    }

    #[test]
    fn status_and_ranges() {
        assert!(validate_status(&json!({"status":"ACTIVE"})).is_ok());
        assert!(validate_status(&json!({"status":"active"})).is_err());
        assert_eq!(validate_extend_trial(&json!({"days":30})).unwrap(), 30);
        assert!(validate_extend_trial(&json!({"days":1.5})).is_err());
        assert_eq!(validate_media_retention(&json!({})).unwrap(), None);
        assert_eq!(
            validate_media_retention(&json!({"mediaRetentionDays":null})).unwrap(),
            None
        );
        assert!(validate_media_retention(&json!({"mediaRetentionDays":29})).is_err());
        assert!(validate_cancel(&json!({})).unwrap());
    }

    #[test]
    fn host_rules() {
        assert!(dto_host_shape_ok("shop.example.com"));
        assert!(!dto_host_shape_ok("Shop.example.com"));
    }

    #[test]
    fn money_exact() {
        assert_eq!(parse_poisha("1500.00"), Some(150000));
        assert_eq!(parse_poisha("10.005"), Some(1001));
        assert_eq!(parse_poisha("-2.5"), Some(-250));
        assert_eq!(fmt_poisha(150000), "1500.00");
        assert_eq!(proration_poisha("1000.00", 10, 30), 33333);
        assert_eq!(coupon_discount_poisha("PERCENT", "10", 100000), 10000);
        assert_eq!(coupon_discount_poisha("FIXED", "2000.00", 100000), 100000);
        assert_eq!(tax_poisha(100000, "5", false), 5000);
        assert_eq!(tax_poisha(100000, "5", true), 0);
    }

    #[test]
    fn dates_and_hmac() {
        // 2026-01-31 + 1 month clamps to Feb 28.
        let jan31 = 1_769_817_600_000; // 2026-01-31T00:00:00Z
        assert_eq!(iso_ms(jan31), "2026-01-31T00:00:00.000Z");
        assert_eq!(
            iso_ms(add_interval_ms(jan31, "MONTHLY", None)),
            "2026-02-28T00:00:00.000Z"
        );
        assert_eq!(whole_days_between(0, DAY_MS * 3 + 5), 3);
    }
}
