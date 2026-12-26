//! PATCH merge + validation per section (Node SettingsService
//! update* methods + DTO bounds). Input is the current stored row
//! with secrets decrypted in memory; output is the next stored
//! value (secrets still plaintext here — secret::encrypt_row runs
//! before the upsert). Omit = keep stored; explicit empty string
//! clears string/secret fields (Node semantics); JSON null = omit
//! except where Node treats it as a value (trialAddOnSlugs,
//! refundPolicy.periodDays, pricePerUnit, sms provider).

use serde_json::{Map, Value, json};

use super::dto::{
    as_bool, as_f64, as_string, bad, field, int_value, is_branding_image_url, is_email, js_len,
    obj, opt_bool, opt_decimal, opt_int, opt_string,
};
use super::value::{Env, Rows, split_from};
use crate::error::ApiError;

pub fn cur<'a>(rows: &'a Rows, key: &str) -> Option<&'a Map<String, Value>> {
    obj(rows.get(key))
}

/// pick(): omitted/null keeps stored, empty string clears.
pub fn pick(
    body: &Map<String, Value>,
    key: &str,
    prev: Option<&Value>,
    max: usize,
) -> Result<Value, ApiError> {
    match opt_string(body, key, max)? {
        Some(s) => {
            let t = s.trim();
            Ok(if t.is_empty() { Value::Null } else { json!(t) })
        }
        None => {
            let kept = as_string(prev);
            Ok(if kept.is_empty() {
                Value::Null
            } else {
                json!(kept)
            })
        }
    }
}

pub fn section_body<'a>(
    body: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a Map<String, Value>>, ApiError> {
    match field(body, key) {
        None => Ok(None),
        Some(v) => obj(Some(v))
            .map(Some)
            .ok_or_else(|| bad(format!("{key} must be an object"))),
    }
}

pub fn enabled_of(
    patch: Option<&Map<String, Value>>,
    prev: Option<&Map<String, Value>>,
) -> Result<bool, ApiError> {
    match patch {
        Some(p) => Ok(opt_bool(p, "enabled")?
            .unwrap_or_else(|| as_bool(prev.and_then(|m| m.get("enabled")), false))),
        None => Ok(as_bool(prev.and_then(|m| m.get("enabled")), false)),
    }
}

pub fn update_smtp(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = cur(rows, "smtp");
    let host = opt_string(body, "host", 255)?
        .unwrap_or_else(|| as_string(current.and_then(|m| m.get("host"))).to_string())
        .trim()
        .to_string();
    let port = opt_int(body, "port", 1, 65535)?
        .unwrap_or_else(|| as_f64(current.and_then(|m| m.get("port")), 587.0) as i64);
    let secure = opt_bool(body, "secure")?
        .unwrap_or_else(|| as_bool(current.and_then(|m| m.get("secure")), false));
    let user = opt_string(body, "user", 255)?
        .unwrap_or_else(|| as_string(current.and_then(|m| m.get("user"))).to_string())
        .trim()
        .to_string();
    // Omit = keep stored password; explicit value replaces (empty clears).
    let pass = match opt_string(body, "pass", 500)? {
        Some(p) => {
            let t = p.trim();
            (!t.is_empty()).then(|| t.to_string())
        }
        None => {
            let kept = as_string(current.and_then(|m| m.get("pass")));
            (!kept.is_empty()).then(|| kept.to_string())
        }
    };
    let incoming_from = opt_string(body, "from", 255)?
        .unwrap_or_else(|| as_string(current.and_then(|m| m.get("from"))).to_string());
    let incoming_from = incoming_from.trim().to_string();
    if !incoming_from.is_empty() && !incoming_from.contains('<') && !is_email(&incoming_from) {
        return Err(bad("from must be an email"));
    }
    let (parsed_name, from) = split_from(&incoming_from);
    let from_name = match opt_string(body, "fromName", 100)? {
        Some(n) => n.trim().replace(['"', '<', '>'], ""),
        None if !parsed_name.is_empty() => parsed_name,
        None => as_string(current.and_then(|m| m.get("fromName"))).to_string(),
    };
    if host.is_empty() {
        return Err(bad("SMTP host is required"));
    }
    if !(1..=65535).contains(&port) {
        return Err(bad("SMTP port must be between 1 and 65535"));
    }
    if !from.is_empty() && !is_email(&from) {
        return Err(bad("SMTP from must be a valid email"));
    }
    if js_len(&from_name) > 100 {
        return Err(bad("SMTP sender name must be at most 100 characters"));
    }
    let mut next = json!({
        "host": host, "port": port, "secure": secure, "user": user,
        "from": from, "fromName": from_name,
    });
    if let Some(p) = pass {
        next["pass"] = json!(p);
    }
    Ok(next)
}

pub fn update_trial(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = super::value::trial_view(rows);
    let trial_days = opt_int(body, "trialDays", 0, 365)?
        .unwrap_or_else(|| int_value(&current["trialDays"]).unwrap_or(14));
    let grace_days = opt_int(body, "graceDays", 0, 90)?
        .unwrap_or_else(|| int_value(&current["graceDays"]).unwrap_or(7));
    let slugs: Value = match body.get("trialAddOnSlugs") {
        None => current["trialAddOnSlugs"].clone(),
        Some(Value::Null) => Value::Null,
        Some(Value::Array(items)) => {
            let mut out: Vec<String> = Vec::new();
            for item in items {
                let Some(s) = item.as_str() else {
                    return Err(bad(
                        "trialAddOnSlugs must be null or an array of add-on slugs",
                    ));
                };
                let t = s.trim().to_string();
                if !t.is_empty() && !out.contains(&t) {
                    out.push(t);
                }
            }
            json!(out)
        }
        Some(_) => {
            return Err(bad(
                "trialAddOnSlugs must be null or an array of add-on slugs",
            ));
        }
    };
    let policy = match opt_string(body, "trialEndPolicy", 64)? {
        Some(p) if p == "grace_then_suspend" || p == "suspend_immediately" => p,
        Some(_) => {
            return Err(bad(
                "trialEndPolicy must be grace_then_suspend or suspend_immediately",
            ));
        }
        None => as_string(current.get("trialEndPolicy")).to_string(),
    };
    let email_v = opt_bool(body, "requireEmailVerification")?
        .unwrap_or_else(|| as_bool(current.get("requireEmailVerification"), true));
    let phone_v = opt_bool(body, "requirePhoneVerification")?
        .unwrap_or_else(|| as_bool(current.get("requirePhoneVerification"), false));
    Ok(json!({
        "trialDays": trial_days, "graceDays": grace_days,
        "trialAddOnSlugs": slugs, "trialEndPolicy": policy,
        "requireEmailVerification": email_v,
        "requirePhoneVerification": phone_v,
    }))
}

pub fn update_billing(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = super::value::billing_view(rows);
    let min_deposit = match opt_int(body, "minDepositBdt", 0, i64::MAX)? {
        Some(n) => json!(n),
        None => current["minDepositBdt"].clone(),
    };
    let refund_patch = section_body(body, "refundPolicy")?;
    let refund_cur = obj(current.get("refundPolicy"));
    let enabled = match refund_patch {
        Some(p) => opt_bool(p, "enabled")?
            .unwrap_or_else(|| as_bool(refund_cur.and_then(|m| m.get("enabled")), false)),
        None => as_bool(refund_cur.and_then(|m| m.get("enabled")), false),
    };
    let period: Value = match refund_patch.and_then(|p| p.get("periodDays")) {
        None => refund_cur
            .and_then(|m| m.get("periodDays"))
            .cloned()
            .unwrap_or(Value::Null),
        Some(Value::Null) => Value::Null,
        Some(v) => {
            let n = int_value(v)
                .filter(|n| (0..=3650).contains(n))
                .ok_or_else(|| {
                    bad("refundPolicy.periodDays must be null or an integer between 0 and 3650")
                })?;
            json!(n)
        }
    };
    let pos_grace = opt_int(body, "posGraceOrders", 0, 10000)?
        .unwrap_or_else(|| int_value(&current["posGraceOrders"]).unwrap_or(10));
    Ok(json!({
        "minDepositBdt": min_deposit,
        "refundPolicy": { "enabled": enabled, "periodDays": period },
        "posGraceOrders": pos_grace,
    }))
}

pub fn update_retention(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = super::value::retention_view(rows);
    let months = opt_int(body, "platformMediaRetentionMonths", 1, 120)?
        .unwrap_or_else(|| int_value(&current["platformMediaRetentionMonths"]).unwrap_or(12));
    Ok(json!({ "platformMediaRetentionMonths": months }))
}

pub fn update_tax(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = super::value::tax_view(rows);
    let rate = opt_decimal(body, "ratePercent", "0", Some("100"))?
        .unwrap_or_else(|| current["ratePercent"].clone());
    let label = opt_string(body, "label", 100)?
        .unwrap_or_else(|| as_string(current.get("label")).to_string())
        .trim()
        .to_string();
    if js_len(&label) > 100 {
        return Err(bad("label must be at most 100 characters"));
    }
    let inclusive =
        opt_bool(body, "inclusive")?.unwrap_or_else(|| as_bool(current.get("inclusive"), false));
    Ok(json!({ "ratePercent": rate, "label": label, "inclusive": inclusive }))
}

pub fn update_branding(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = super::value::branding_view(rows);
    let get = |key: &str, max: usize| -> Result<String, ApiError> {
        Ok(opt_string(body, key, max)?
            .unwrap_or_else(|| as_string(current.get(key)).to_string())
            .trim()
            .to_string())
    };
    let name = get("platformName", 100)?;
    let support = get("supportEmail", 255)?;
    let logo = get("logoUrl", super::dto::BRANDING_IMAGE_MAX_LENGTH)?;
    let logo_light = get("logoUrlLight", super::dto::BRANDING_IMAGE_MAX_LENGTH)?;
    let logo_dark = get("logoUrlDark", super::dto::BRANDING_IMAGE_MAX_LENGTH)?;
    let favicon = get("faviconUrl", super::dto::BRANDING_IMAGE_MAX_LENGTH)?;
    if name.is_empty() || js_len(&name) > 100 {
        return Err(bad(
            "platformName is required and must be at most 100 characters",
        ));
    }
    if !support.is_empty() && !is_email(&support) {
        return Err(bad("supportEmail must be a valid email"));
    }
    for (value, field_name) in [
        (&logo, "logoUrl"),
        (&logo_light, "logoUrlLight"),
        (&logo_dark, "logoUrlDark"),
        (&favicon, "faviconUrl"),
    ] {
        if !value.is_empty() && !is_branding_image_url(value) {
            return Err(bad(format!(
                "{field_name} must be an http(s) URL or a data:image/* URL no longer than {} characters",
                super::dto::BRANDING_IMAGE_MAX_LENGTH
            )));
        }
    }
    Ok(json!({
        "platformName": name, "supportEmail": support,
        "logoUrl": logo, "logoUrlLight": logo_light, "logoUrlDark": logo_dark,
        "faviconUrl": favicon,
    }))
}

pub fn update_maintenance(rows: &Rows, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = super::value::maintenance_view(rows);
    let enabled =
        opt_bool(body, "enabled")?.unwrap_or_else(|| as_bool(current.get("enabled"), false));
    let message = opt_string(body, "message", 500)?
        .unwrap_or_else(|| as_string(current.get("message")).to_string())
        .trim()
        .to_string();
    if js_len(&message) > 500 {
        return Err(bad("message must be at most 500 characters"));
    }
    Ok(json!({ "enabled": enabled, "message": message }))
}

pub fn update_landing(rows: &Rows, body: &Map<String, Value>, env: Env) -> Result<Value, ApiError> {
    let current = super::value::landing_view(rows, env);
    let locale = match opt_string(body, "defaultLocale", 8)? {
        Some(l) if l == "en" || l == "bn" => l,
        Some(_) => return Err(bad("defaultLocale must be 'en' or 'bn'")),
        None => as_string(current.get("defaultLocale")).to_string(),
    };
    // Stored indexing keeps its stored value while env wins (Node
    // storedIndexing), so read the raw row, not the effective view.
    let stored_indexing = as_bool(
        cur(rows, "landing").and_then(|m| m.get("seoIndexingEnabled")),
        true,
    );
    let indexing = opt_bool(body, "seoIndexingEnabled")?.unwrap_or(stored_indexing);
    Ok(json!({ "defaultLocale": locale, "seoIndexingEnabled": indexing }))
}

pub fn update_org_limit(body: &Map<String, Value>) -> Result<Value, ApiError> {
    let limit = opt_int(body, "limit", 1, 100)?
        .ok_or_else(|| bad("limit must be an integer between 1 and 100"))?;
    Ok(json!({ "limit": limit }))
}

pub fn update_saas(rows: &Rows, key: &str, body: &Map<String, Value>) -> Result<Value, ApiError> {
    let current = super::value::saas_view(rows, key);
    let (unit_a, unit_b) = if key == "saas_smtp" {
        ("PER_EMAIL", "PER_1000")
    } else {
        ("PER_SMS", "PER_1000")
    };
    let unit = match opt_string(body, "unit", 16)? {
        Some(u) if u == unit_a || u == unit_b => u,
        Some(_) => return Err(bad(format!("unit must be '{unit_a}' or '{unit_b}'"))),
        None => as_string(current.get("unit")).to_string(),
    };
    let price: Value = match body.get("pricePerUnit") {
        None => current["pricePerUnit"].clone(),
        Some(Value::Null) => Value::Null,
        Some(_) => opt_decimal(body, "pricePerUnit", "0", None)?
            .ok_or_else(|| bad("pricePerUnit must be null or a number >= 0"))?,
    };
    let free = opt_int(body, "freeAllowance", 0, 20)?
        .unwrap_or_else(|| int_value(&current["freeAllowance"]).unwrap_or(10));
    let low = opt_int(body, "lowBalanceThreshold", 0, i64::MAX)?
        .unwrap_or_else(|| int_value(&current["lowBalanceThreshold"]).unwrap_or(10));
    let expiry_patch = section_body(body, "expiry")?;
    let expiry_cur = obj(current.get("expiry"));
    let mode = match expiry_patch {
        Some(p) => match opt_string(p, "mode", 16)? {
            Some(m) if ["NONE", "FIXED_DAYS", "END_OF_PERIOD"].contains(&m.as_str()) => m,
            Some(_) => {
                return Err(bad(
                    "expiry.mode must be 'NONE', 'FIXED_DAYS' or 'END_OF_PERIOD'",
                ));
            }
            None => as_string(expiry_cur.and_then(|m| m.get("mode"))).to_string(),
        },
        None => as_string(expiry_cur.and_then(|m| m.get("mode"))).to_string(),
    };
    let days = match expiry_patch {
        Some(p) => opt_int(p, "days", 1, i64::MAX)?,
        None => None,
    }
    .unwrap_or_else(|| int_value(&current["expiry"]["days"]).unwrap_or(90));
    let warn = match expiry_patch {
        Some(p) => opt_int(p, "warnDays", 0, i64::MAX)?,
        None => None,
    }
    .unwrap_or_else(|| int_value(&current["expiry"]["warnDays"]).unwrap_or(7));
    Ok(json!({
        "unit": unit, "pricePerUnit": price, "freeAllowance": free,
        "lowBalanceThreshold": low,
        "expiry": { "mode": mode, "days": days, "warnDays": warn },
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn body(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap_or_default()
    }

    #[test]
    fn secret_omit_keeps_empty_clears() {
        let mut rows = Rows::new();
        rows.insert(
            "oauth".into(),
            json!({"google": {"enabled": true, "clientId": "id", "clientSecret": "keep-me"}}),
        );
        let next = super::super::update_apps::update_oauth(
            &rows,
            &body(json!({"google": {"enabled": false}})),
        )
        .unwrap();
        assert_eq!(next["google"]["clientSecret"], "keep-me");
        let cleared = super::super::update_apps::update_oauth(
            &rows,
            &body(json!({"google": {"clientSecret": ""}})),
        )
        .unwrap();
        assert_eq!(cleared["google"]["clientSecret"], Value::Null);
    }

    #[test]
    fn smtp_pass_omit_keeps() {
        let mut rows = Rows::new();
        rows.insert(
            "smtp".into(),
            json!({"host": "h", "port": 587, "pass": "pw", "from": "a@b.co"}),
        );
        let next = update_smtp(&rows, &body(json!({"host": "h2"}))).unwrap();
        assert_eq!(next["pass"], "pw");
        assert!(update_smtp(&rows, &body(json!({"host": ""}))).is_err());
    }

    #[test]
    fn tax_decimal_exact() {
        let rows = Rows::new();
        let next = update_tax(&rows, &body(json!({"ratePercent": 7.5}))).unwrap();
        assert_eq!(next["ratePercent"], json!(7.5));
        assert!(update_tax(&rows, &body(json!({"ratePercent": 100.01}))).is_err());
    }
}
