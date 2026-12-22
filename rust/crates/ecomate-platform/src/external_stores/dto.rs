//! External-stores pure rules (Node external-stores dto/* +
//! service normalisers, main): provider/status allowlists,
//! claim/sync DTO validation, domain/optional normalisation.
//! The binding row has no lease columns (DDL verified) — claim
//! is the DB-unique insert, PENDING expiry is the Node sweep.

use serde_json::Value;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub const STORE_PROVIDERS: [&str; 3] = ["WOOCOMMERCE", "SHOPIFY", "CUSTOM"];
pub const SETTABLE_STATUSES: [&str; 3] = ["ACTIVE", "DISCONNECTED", "BLOCKED"];
pub const STORE_ALREADY_BOUND: &str = "STORE_ALREADY_BOUND";
pub const BINDING_NOT_FOUND: &str = "External store not found";

/// Node normaliseDomain: trim + lowercase, empty = None.
pub fn normalise_domain(domain: Option<&str>) -> Option<String> {
    domain
        .map(|d| d.trim().to_ascii_lowercase())
        .filter(|d| !d.is_empty())
}

/// Node normaliseOptional: trim, empty = None.
pub fn normalise_optional(value: Option<&str>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn validation(messages: Vec<String>) -> ApiError {
    ApiError(HttpError::validation(messages))
}

fn is_uuid(v: &Value) -> bool {
    v.as_str().is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
}

/// Validated claim input (Node ClaimBindingDto).
pub struct ClaimInput {
    pub store_id: String,
    pub tenant_id: String,
    pub provider: String,
    pub provider_store_id: Option<String>,
    pub domain_normalised: Option<String>,
    pub identity_fingerprint: String,
}

pub fn parse_claim(body: &Value) -> Result<ClaimInput, ApiError> {
    let mut errors: Vec<String> = Vec::new();
    for field in ["storeId", "tenantId"] {
        if !is_uuid(&body[field]) {
            errors.push(format!("{field} must be a UUID"));
        }
    }
    let provider = body["provider"].as_str().unwrap_or_default();
    if !STORE_PROVIDERS.contains(&provider) {
        errors.push(format!(
            "provider must be one of the following values: {}",
            STORE_PROVIDERS.join(", ")
        ));
    }
    for field in ["providerStoreId", "domainNormalised"] {
        match &body[field] {
            Value::Null => {}
            Value::String(s) if s.chars().count() <= 255 => {}
            Value::String(_) => errors.push(format!(
                "{field} must be shorter than or equal to 255 characters"
            )),
            _ => errors.push(format!("{field} must be a string")),
        }
    }
    let fingerprint = body["identityFingerprint"].as_str().unwrap_or_default();
    if !body["identityFingerprint"].is_string() {
        errors.push("identityFingerprint must be a string".into());
    } else {
        if fingerprint.chars().count() != 64 {
            errors.push("identityFingerprint must be longer than or equal to 64 characters".into());
        }
        if fingerprint.len() != 64 || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit()) {
            errors.push("identityFingerprint must match /^[0-9a-f]+$/i regular expression".into());
        }
    }
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    Ok(ClaimInput {
        store_id: body["storeId"].as_str().unwrap_or_default().to_string(),
        tenant_id: body["tenantId"].as_str().unwrap_or_default().to_string(),
        provider: provider.to_string(),
        provider_store_id: normalise_optional(body["providerStoreId"].as_str()),
        domain_normalised: normalise_domain(body["domainNormalised"].as_str()),
        identity_fingerprint: fingerprint.to_ascii_lowercase(),
    })
}

/// Node UpdateBindingStatusDto.
pub fn parse_status(body: &Value) -> Result<String, ApiError> {
    let status = body["status"].as_str().unwrap_or_default();
    if SETTABLE_STATUSES.contains(&status) {
        Ok(status.to_string())
    } else {
        Err(validation(vec![format!(
            "status must be one of the following values: {}",
            SETTABLE_STATUSES.join(", ")
        )]))
    }
}

/// Validated sync report (Node SyncReportDto): lastError
/// omitted = untouched, explicit null = cleared.
pub struct SyncInput {
    /// Wall-time text for the ::timestamp bind.
    pub last_sync_at: String,
    pub last_error: Option<Option<String>>,
}

pub fn parse_sync(body: &Value) -> Result<SyncInput, ApiError> {
    let mut errors: Vec<String> = Vec::new();
    let last_sync_at = match &body["lastSyncAt"] {
        Value::Null => crate::rowjson::wall_now(),
        Value::String(s) if is_date_string(s) => s.trim_end_matches('Z').replace('T', " "),
        _ => {
            errors.push("lastSyncAt must be a valid ISO 8601 date string".into());
            crate::rowjson::wall_now()
        }
    };
    let last_error = match body.get("lastError") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if s.chars().count() <= 1000 => Some(Some(s.clone())),
        Some(Value::String(_)) => {
            errors.push("lastError must be shorter than or equal to 1000 characters".into());
            None
        }
        Some(_) => {
            errors.push("lastError must be a string".into());
            None
        }
    };
    if !errors.is_empty() {
        return Err(validation(errors));
    }
    Ok(SyncInput {
        last_sync_at,
        last_error,
    })
}

/// ISO-8601 date-string shape (class-validator IsDateString).
fn is_date_string(s: &str) -> bool {
    let b = s.as_bytes();
    s.len() >= 10
        && b.get(4) == Some(&b'-')
        && b.get(7) == Some(&b'-')
        && s[..4].bytes().all(|c| c.is_ascii_digit())
        && s[5..7].bytes().all(|c| c.is_ascii_digit())
        && s[8..10].bytes().all(|c| c.is_ascii_digit())
        && (s.len() == 10 || matches!(b.get(10), Some(b'T') | Some(b' ')))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalisers() {
        assert_eq!(
            normalise_domain(Some(" Shop.Example.COM ")).as_deref(),
            Some("shop.example.com")
        );
        assert_eq!(normalise_domain(Some("  ")), None);
        assert_eq!(normalise_optional(Some(" x ")).as_deref(), Some("x"));
    }

    #[test]
    fn claim_validation() {
        let ok = parse_claim(&json!({
            "storeId": "11111111-1111-4111-8111-111111111111",
            "tenantId": "22222222-2222-4222-8222-222222222222",
            "provider": "SHOPIFY",
            "domainNormalised": " Shop.Example.com ",
            "identityFingerprint": "A".repeat(64),
        }))
        .unwrap();
        assert_eq!(ok.domain_normalised.as_deref(), Some("shop.example.com"));
        assert_eq!(ok.identity_fingerprint, "a".repeat(64));
        assert!(parse_claim(&json!({"provider": "NATIVE"})).is_err());
        assert!(parse_status(&json!({"status": "PENDING"})).is_err());
        assert_eq!(
            parse_status(&json!({"status": "ACTIVE"})).unwrap(),
            "ACTIVE"
        );
    }

    #[test]
    fn sync_omitted_vs_null() {
        let omitted = parse_sync(&json!({})).unwrap();
        assert!(omitted.last_error.is_none());
        let cleared = parse_sync(&json!({"lastError": null})).unwrap();
        assert_eq!(cleared.last_error, Some(None));
        assert!(parse_sync(&json!({"lastSyncAt": "nope"})).is_err());
    }
}
