//! Domains pure rules + DTO validation (Node domains DTOs,
//! edge-redirect sanitisePath, internal TenantDomainView).

use serde_json::{Map, Value, json};

use super::config::dns_instructions;
use crate::error::ApiError;
use ecomate_core::error::HttpError;

/// 400 helper.
pub fn bad(msg: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(msg))
}

/// Hostname shape: labels [a-z0-9-], no leading/trailing hyphen
/// or dot, at least one dot, total <= 253 (DNS limits).
#[allow(dead_code)]
pub fn hostname_shape_ok(host: &str) -> bool {
    let h = host.trim().to_lowercase();
    if h.is_empty() || h.len() > 253 || !h.contains('.') {
        return false;
    }
    h.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// Edge-redirect sanitisePath: origin-form path+query only;
/// anything else collapses to '/'.
pub fn sanitise_path(raw: Option<&str>) -> String {
    let uri = raw.unwrap_or("/").trim();
    if !uri.starts_with('/')
        || uri.starts_with("//")
        || uri.contains('\\')
        || uri.bytes().any(|b| b <= 0x1f || b == 0x7f)
    {
        return "/".to_string();
    }
    uri.to_string()
}

/// ParseUUIDPipe parity.
pub fn parse_uuid(raw: &str) -> Result<String, ApiError> {
    uuid::Uuid::parse_str(raw)
        .map(|u| u.to_string())
        .map_err(|_| bad("Validation failed (uuid is expected)"))
}

/// JSON body object (Nest body pipe: non-object = validation 400).
pub fn body_object(body: &Value) -> Result<Map<String, Value>, ApiError> {
    body.as_object()
        .cloned()
        .ok_or_else(|| bad("request body must be an object"))
}

fn hostname_pattern_ok(value: &str, allow_empty: bool) -> bool {
    // UpdateDomainConfigDto HOSTNAME_PATTERN:
    // ^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$ (case-insensitive)
    if value.is_empty() {
        return allow_empty;
    }
    let lower = value.to_lowercase();
    let Some((head, tld)) = lower.rsplit_once('.') else {
        return false;
    };
    !head.is_empty()
        && head
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        && head
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && tld.len() >= 2
        && tld.bytes().all(|b| b.is_ascii_lowercase())
}

/// UpdateDomainConfigDto validation (class-validator messages).
/// Returns only known fields, Node whitelist behaviour.
pub fn validate_config_update(body: &Value) -> Result<Map<String, Value>, ApiError> {
    let obj = body_object(body)?;
    let mut out = Map::new();
    let mut errors: Vec<String> = Vec::new();
    for (field, allow_empty) in [
        ("primaryDomain", false),
        ("appDomain", true),
        ("fallbackDomain", true),
        ("customDomainCname", true),
    ] {
        if let Some(v) = obj.get(field) {
            match v.as_str() {
                Some(s) if hostname_pattern_ok(s, allow_empty) => {
                    out.insert(field.into(), v.clone());
                }
                Some(_) => errors.push(format!("{field} must match hostname pattern")),
                None => errors.push(format!("{field} must be a string")),
            }
        }
    }
    if let Some(v) = obj.get("baseDomains") {
        match v.as_array() {
            Some(list)
                if list
                    .iter()
                    .all(|x| x.as_str().is_some_and(|s| hostname_pattern_ok(s, false))) =>
            {
                out.insert("baseDomains".into(), v.clone());
            }
            _ => errors.push("each value in baseDomains must match hostname pattern".into()),
        }
    }
    for field in ["landingUrl", "adminUrl"] {
        if let Some(v) = obj.get(field) {
            if v.is_string() {
                out.insert(field.into(), v.clone());
            } else {
                errors.push(format!("{field} must be a string"));
            }
        }
    }
    for field in ["customDomainEdgeIpv4", "customDomainEdgeIpv6"] {
        if let Some(v) = obj.get(field) {
            match v.as_array() {
                Some(list) if list.iter().all(Value::is_string) => {
                    out.insert(field.into(), v.clone());
                }
                _ => errors.push(format!("each value in {field} must be a string")),
            }
        }
    }
    for field in ["allowExternalFallback", "primaryHealthy"] {
        if let Some(v) = obj.get(field) {
            if v.is_boolean() {
                out.insert(field.into(), v.clone());
            } else {
                errors.push(format!("{field} must be a boolean value"));
            }
        }
    }
    if let Some(v) = obj.get("platformHosts") {
        if v.is_object() {
            out.insert("platformHosts".into(), v.clone());
        } else {
            errors.push("platformHosts must be an object".into());
        }
    }
    if errors.is_empty() {
        Ok(out)
    } else {
        Err(ApiError(HttpError::validation(errors)))
    }
}

/// AddDomainDto (internal surface forces type CUSTOM after this).
pub struct AddDomain {
    /// Host as sent (service normalises).
    pub host: String,
    /// MAIN / REDIRECT / STANDARD when sent.
    pub purpose: Option<String>,
}

/// Validate AddDomainDto shape (host pattern + enums).
pub fn validate_add_domain(body: &Value) -> Result<AddDomain, ApiError> {
    let obj = body_object(body)?;
    let mut errors: Vec<String> = Vec::new();
    let host = match obj.get("host").and_then(Value::as_str) {
        Some(h) if dto_host_shape_ok(h) => h.to_string(),
        Some(_) => {
            errors.push("host must be a valid lower-case hostname".into());
            String::new()
        }
        None => {
            errors.push("host must be a string".into());
            String::new()
        }
    };
    if let Some(t) = obj.get("type")
        && !matches!(t.as_str(), Some("SUBDOMAIN" | "CUSTOM"))
    {
        errors.push("type must be one of the following values: SUBDOMAIN, CUSTOM".into());
    }
    let purpose = match obj.get("purpose") {
        None => None,
        Some(p) => match p.as_str() {
            Some(s @ ("MAIN" | "REDIRECT" | "STANDARD")) => Some(s.to_string()),
            _ => {
                errors.push(
                    "purpose must be one of the following values: MAIN, REDIRECT, STANDARD".into(),
                );
                None
            }
        },
    };
    if errors.is_empty() {
        Ok(AddDomain { host, purpose })
    } else {
        Err(ApiError(HttpError::validation(errors)))
    }
}

/// AddDomainDto host regex ^[a-z0-9](?:[a-z0-9.-]{1,251}[a-z0-9])$
fn dto_host_shape_ok(host: &str) -> bool {
    let bytes = host.as_bytes();
    (3..=253).contains(&bytes.len())
        && bytes
            .first()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'.')
}

/// SetRedirectDto { enabled: boolean }.
pub fn validate_set_redirect(body: &Value) -> Result<bool, ApiError> {
    let obj = body_object(body)?;
    obj.get("enabled").and_then(Value::as_bool).ok_or_else(|| {
        ApiError(HttpError::validation(vec![
            "enabled must be a boolean value".into(),
        ]))
    })
}

/// Internal TenantDomainView: token never a field; it appears
/// only as the TXT value inside DNS instructions while a custom
/// domain needs setup (Node toView).
pub fn to_view(config: &Value, row: &Value) -> Value {
    let get = |k: &str| row.get(k).cloned().unwrap_or(Value::Null);
    let dns = if row.get("type").and_then(Value::as_str) == Some("CUSTOM")
        && matches!(
            row.get("status").and_then(Value::as_str),
            Some("PENDING" | "FAILED")
        ) {
        dns_instructions(
            config,
            row.get("host").and_then(Value::as_str).unwrap_or_default(),
            row.get("verificationToken").and_then(Value::as_str),
            row.get("isApex").and_then(Value::as_bool).unwrap_or(false),
        )
    } else {
        Value::Null
    };
    json!({
        "id": get("id"),
        "host": get("host"),
        "type": get("type"),
        "isPrimary": get("isPrimary"),
        "role": row.get("role").cloned().unwrap_or_else(|| json!("STANDARD")),
        "isApex": row.get("isApex").cloned().unwrap_or(json!(false)),
        "redirectToHost": get("redirectToHost"),
        "status": get("status"),
        "tlsStatus": get("tlsStatus"),
        "verifiedAt": get("verifiedAt"),
        "lastCheckedAt": get("lastCheckedAt"),
        "createdAt": get("createdAt"),
        // Phase 5 gap: owning EcoMate Website (null = legacy /
        // tenant-level row); admin domain editor scopes by this.
        "websiteId": get("websiteId"),
        "websiteRole": get("websiteRole"),
        "dns": dns,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn hostname_rules() {
        assert!(hostname_shape_ok("shop.example.com"));
        assert!(!hostname_shape_ok("localhost"));
        assert!(!hostname_shape_ok("-bad.example.com"));
        assert!(!hostname_shape_ok("bad..example.com"));
        assert!(!hostname_shape_ok("exa mple.com"));
    }

    #[test]
    fn sanitise_path_rules() {
        assert_eq!(sanitise_path(Some("/admin?x=1")), "/admin?x=1");
        assert_eq!(sanitise_path(Some("//evil.com")), "/");
        assert_eq!(sanitise_path(Some("https://evil.com")), "/");
        assert_eq!(sanitise_path(None), "/");
        assert_eq!(sanitise_path(Some("/a\\b")), "/");
    }
}
