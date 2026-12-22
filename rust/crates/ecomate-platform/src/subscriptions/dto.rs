//! Billing query/body rules (Node BillingService + DTOs,
//! main 69d487c). Messages Node-exact where the service throws.

use serde::Deserialize;
use serde_json::Value;

/// Node SUBSCRIPTION_STATUSES allowlist.
pub const SUBSCRIPTION_STATUSES: [&str; 7] = [
    "TRIAL",
    "ACTIVE",
    "PAST_DUE",
    "PAYMENT_PENDING",
    "SUSPENDED",
    "CANCELLED",
    "EXPIRED",
];

/// Node PROOF_STATUSES allowlist.
pub const PROOF_STATUSES: [&str; 3] = ["PENDING", "APPROVED", "REJECTED"];

/// Node INVOICE_STATUSES allowlist.
pub const INVOICE_STATUSES: [&str; 5] = ["DRAFT", "OPEN", "PAID", "VOID", "UNCOLLECTIBLE"];

/// Node INVOICE_KINDS allowlist.
pub const INVOICE_KINDS: [&str; 5] = ["SUBSCRIPTION", "ONE_TIME", "METERED", "MANUAL", "TOPUP"];

/// Paged list query (page/limit/search + module filters).
#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    /// Status filter.
    pub status: Option<String>,
    /// Kind filter (invoices).
    pub kind: Option<String>,
    /// Tenant filter (Node query name `tenantId`).
    #[serde(rename = "tenantId")]
    pub tenant_id: Option<String>,
    /// Active filter (coupons/offers: literal true/false).
    pub active: Option<String>,
    /// Search term.
    pub search: Option<String>,
    /// Page.
    pub page: Option<String>,
    /// Limit.
    pub limit: Option<String>,
}

/// Validate an uppercased allowlist filter; Err = Node 400 message.
pub fn normalise_allowlist(
    raw: Option<&str>,
    allowlist: &[&str],
    message: &'static str,
) -> Result<Option<String>, &'static str> {
    match raw {
        None | Some("") => Ok(None),
        Some(s) => {
            let up = s.to_uppercase();
            if allowlist.contains(&up.as_str()) {
                Ok(Some(up))
            } else {
                Err(message)
            }
        }
    }
}

/// Subscription status filter.
pub fn normalise_status(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    normalise_allowlist(raw, &SUBSCRIPTION_STATUSES, "Unknown subscription status")
}

/// Trimmed non-empty search term (Node `query.search?.trim()`).
pub fn search_term(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Optional trimmed string body field; empty -> None (Node
/// `dto.x?.trim() || null`).
pub fn opt_trimmed(body: &Value, key: &str) -> Option<String> {
    body.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Payment-method type allowlist (CreatePaymentMethodDto).
pub const METHOD_TYPES: [&str; 5] = ["BKASH", "NAGAD", "ROCKET", "BANK", "MANUAL"];

/// Payment-method visibility allowlist.
pub const METHOD_VISIBILITIES: [&str; 2] = ["PUBLIC", "ADMIN_ONLY"];

/// Validate create/update payment-method fields.
pub fn validate_method_fields(body: &Value, creating: bool) -> Result<(), String> {
    if creating || body.get("type").is_some() {
        match body.get("type").and_then(Value::as_str) {
            Some(t) if METHOD_TYPES.contains(&t) => {}
            _ => return Err("type must be one of BKASH, NAGAD, ROCKET, BANK, MANUAL".into()),
        }
    }
    if creating || body.get("name").is_some() {
        match body.get("name").and_then(Value::as_str) {
            Some(n) if !n.trim().is_empty() && n.chars().count() <= 100 => {}
            _ => return Err("name must be 1-100 characters".into()),
        }
    }
    for (key, max) in [
        ("accountName", 100),
        ("accountNumber", 100),
        ("instructions", 2000),
        ("qrMediaUrl", 1000),
    ] {
        if let Some(v) = body.get(key)
            && !v.is_null()
        {
            match v.as_str() {
                Some(s) if s.chars().count() <= max => {}
                _ => {
                    return Err(format!(
                        "{key} must be a string of at most {max} characters"
                    ));
                }
            }
        }
    }
    if let Some(v) = body.get("visibility") {
        match v.as_str() {
            Some(s) if METHOD_VISIBILITIES.contains(&s) => {}
            _ => return Err("visibility must be PUBLIC or ADMIN_ONLY".into()),
        }
    }
    if let Some(v) = body.get("sortOrder") {
        match v.as_i64() {
            Some(n) if n >= 0 => {}
            _ => return Err("sortOrder must be a non-negative integer".into()),
        }
    }
    if let Some(v) = body.get("isActive")
        && !v.is_boolean()
    {
        return Err("isActive must be a boolean".into());
    }
    Ok(())
}

/// Validate a create-coupon body (CreateCouponDto + service
/// checks). Returns the normalised code on success.
pub fn validate_create_coupon(body: &Value) -> Result<String, String> {
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_uppercase();
    let code_ok = (3..=30).contains(&code.len())
        && code
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !code_ok {
        return Err("code must be 3-30 letters, numbers or hyphens".into());
    }
    let ty = body.get("type").and_then(Value::as_str).unwrap_or("");
    if !["PERCENT", "FIXED"].contains(&ty) {
        return Err("type must be PERCENT or FIXED".into());
    }
    let value = body.get("value").and_then(Value::as_f64);
    match value {
        Some(v) if v.is_finite() && (0.01..=999_999_999.0).contains(&v) => {
            let frac = (v * 100.0).fract().abs();
            if frac > 1e-6 && frac < 1.0 - 1e-6 {
                return Err("value must have at most 2 decimal places".into());
            }
        }
        _ => return Err("value must be between 0.01 and 999999999".into()),
    }
    if ty == "PERCENT" && value.is_some_and(|v| v > 100.0) {
        return Err("Percent coupons cannot exceed 100".into());
    }
    let duration = body.get("duration").and_then(Value::as_str).unwrap_or("");
    if !["ONCE", "FOREVER", "MONTHS"].contains(&duration) {
        return Err("duration must be ONCE, FOREVER or MONTHS".into());
    }
    if duration == "MONTHS" && body.get("durationMonths").and_then(Value::as_i64).is_none() {
        return Err("durationMonths is required for MONTHS coupons".into());
    }
    Ok(code)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn status_allowlists() {
        assert_eq!(normalise_status(Some("trial")).unwrap().unwrap(), "TRIAL");
        assert!(normalise_status(Some("nope")).is_err());
    }

    #[test]
    fn coupon_validation_node_messages() {
        let ok = json!({"code":" save-10 ","type":"PERCENT","value":10,"duration":"ONCE"});
        assert_eq!(validate_create_coupon(&ok).unwrap(), "SAVE-10");
        let pct = json!({"code":"SAVE10","type":"PERCENT","value":101,"duration":"ONCE"});
        assert_eq!(
            validate_create_coupon(&pct).unwrap_err(),
            "Percent coupons cannot exceed 100"
        );
        let months = json!({"code":"SAVE10","type":"FIXED","value":10,"duration":"MONTHS"});
        assert_eq!(
            validate_create_coupon(&months).unwrap_err(),
            "durationMonths is required for MONTHS coupons"
        );
    }

    #[test]
    fn method_validation() {
        assert!(validate_method_fields(&json!({"type":"BKASH","name":"bKash"}), true).is_ok());
        assert!(validate_method_fields(&json!({"type":"CARD","name":"x"}), true).is_err());
        assert!(validate_method_fields(&json!({"isActive":false}), false).is_ok());
    }
}
