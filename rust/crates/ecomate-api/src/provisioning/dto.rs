//! DTOs + error (Node dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde_json::Value;

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
#[allow(dead_code)]
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
    pub fn service_unavailable(m: impl Into<String>) -> Self {
        Self(HttpError::new(503, m))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TenantDataBody {
    pub tenant_id: Option<String>,
    pub slug: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportChunkBody {
    pub tenant_id: Option<String>,
    pub slug: Option<String>,
    pub table: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<i64>,
}

pub fn valid_slug(s: &str) -> bool {
    // Node DTO: ^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$
    let b = s.as_bytes();
    (3..=30).contains(&b.len())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        && b.first().is_some_and(|c| *c != b'-')
        && b.last().is_some_and(|c| *c != b'-')
}

pub fn valid_table(s: &str) -> bool {
    !s.is_empty()
        && s.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn valid_cursor(s: &str) -> bool {
    // ^\(\d+,\d+\)$
    let inner = s.strip_prefix('(').and_then(|v| v.strip_suffix(')'));
    match inner.and_then(|v| v.split_once(',')) {
        Some((a, b)) => {
            !a.is_empty()
                && !b.is_empty()
                && a.chars().all(|c| c.is_ascii_digit())
                && b.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

/// Node tenantTableOrder topo sort: parent before child, alphabetical
/// queue, cycle remainder alphabetical. Pure.
pub fn topo_order(names: &[String], edges: &[(String, String)]) -> Vec<String> {
    use std::collections::{BTreeSet, HashMap};
    let set: BTreeSet<&str> = names.iter().map(String::as_str).collect();
    let mut children: HashMap<&str, BTreeSet<&str>> = HashMap::new();
    let mut indegree: HashMap<&str, usize> = HashMap::new();
    for n in names {
        children.insert(n, BTreeSet::new());
        indegree.insert(n, 0);
    }
    for (child, parent) in edges {
        if !set.contains(child.as_str()) || !set.contains(parent.as_str()) {
            continue;
        }
        if children
            .get_mut(parent.as_str())
            .is_some_and(|s| s.insert(child.as_str()))
            && let Some(d) = indegree.get_mut(child.as_str())
        {
            *d += 1;
        }
    }
    let mut queue: BTreeSet<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|n| indegree[n] == 0)
        .collect();
    let mut ordered: Vec<String> = Vec::new();
    while let Some(name) = queue.iter().next().copied() {
        queue.remove(name);
        ordered.push(name.to_string());
        if let Some(kids) = children.get(name) {
            for kid in kids.clone() {
                if let Some(d) = indegree.get_mut(kid) {
                    *d -= 1;
                    if *d == 0 {
                        queue.insert(kid);
                    }
                }
            }
        }
    }
    if ordered.len() < names.len() {
        let mut remaining: Vec<&str> = names
            .iter()
            .map(String::as_str)
            .filter(|n| !ordered.iter().any(|o| o == n))
            .collect();
        remaining.sort();
        ordered.extend(remaining.into_iter().map(str::to_string));
    }
    ordered
}

/// class-validator @IsEmail pragmatic subset (tenant_auth parity).
pub fn is_email(s: &str) -> bool {
    if s.contains(char::is_whitespace) || s.len() > 254 {
        return false;
    }
    let mut parts = s.split('@');
    let (local, host) = match (parts.next(), parts.next(), parts.next()) {
        (Some(l), Some(h), None) => (l, h),
        _ => return false,
    };
    !local.is_empty()
        && host.contains('.')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && host.split('.').all(|p| !p.is_empty())
}

/// Validated ProvisionTenantDto. `passwordHash` is validated then
/// dropped: the secret never enters the bootstrap input, logs, or
/// any response (Node identity collapse).
#[derive(Debug, Clone)]
pub struct ProvisionInput {
    pub tenant_id: String,
    pub slug: String,
    pub name: String,
    pub owner_email: String,
    pub owner_phone: Option<String>,
    pub owner_name: Option<String>,
    pub canonical_domain: Option<String>,
    /// Merchant-confirmed onboarding delivery charges
    /// (inside Dhaka, outside Dhaka) as exact decimal text.
    /// `None` = not confirmed yet: bootstrap seeds NO delivery
    /// rate (the old silent 60/1000 seed is gone, Boss
    /// 2026-12-30) and the admin confirmation step collects it.
    pub delivery_charges: Option<(String, String)>,
}

fn req_string(body: &Value, field: &str) -> Result<String, ApiError> {
    body.get(field)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad(format!("{field} must be a string")))
}

fn opt_string(body: &Value, field: &str, max: usize) -> Result<Option<String>, ApiError> {
    match body.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            if text.chars().count() > max {
                return Err(ApiError::bad(format!(
                    "{field} must be shorter than or equal to {max} characters"
                )));
            }
            Ok(Some(text.clone()))
        }
        Some(_) => Err(ApiError::bad(format!("{field} must be a string"))),
    }
}

fn max_len(field: &str, value: &str, max: usize) -> Result<(), ApiError> {
    if value.chars().count() > max {
        return Err(ApiError::bad(format!(
            "{field} must be shorter than or equal to {max} characters"
        )));
    }
    Ok(())
}

/// Optional confirmed delivery charges: both inside/outside or
/// neither, each a number >= 0 (explicit 0 = free delivery).
fn parse_delivery_charges(body: &Value) -> Result<Option<(String, String)>, ApiError> {
    let inside = body.get("deliveryChargeInsideDhaka");
    let outside = body.get("deliveryChargeOutsideDhaka");
    let present = |v: Option<&Value>| v.is_some_and(|v| !v.is_null());
    if !present(inside) && !present(outside) {
        return Ok(None);
    }
    let amount = |v: Option<&Value>, field: &str| -> Result<String, ApiError> {
        let n = v
            .and_then(Value::as_f64)
            .filter(|f| f.is_finite() && *f >= 0.0)
            .ok_or_else(|| {
                ApiError::bad(format!(
                    "{field} must be a number greater than or equal to 0 (both inside and outside Dhaka charges are required together)"
                ))
            })?;
        Ok(if n == n.trunc() && n.abs() < 1e15 {
            format!("{}", n as i64)
        } else {
            format!("{n}")
        })
    };
    Ok(Some((
        amount(inside, "deliveryChargeInsideDhaka")?,
        amount(outside, "deliveryChargeOutsideDhaka")?,
    )))
}

pub fn validate_provision(body: &Value) -> Result<ProvisionInput, ApiError> {
    let tenant_id = req_string(body, "tenantId")?;
    if tenant_id.parse::<uuid::Uuid>().is_err() {
        return Err(ApiError::bad("tenantId must be a UUID"));
    }
    let slug = req_string(body, "slug")?;
    if !valid_slug(&slug) {
        return Err(ApiError::bad(
            "slug must match /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/ regular expression",
        ));
    }
    let name = req_string(body, "name")?;
    max_len("name", &name, 80)?;
    let owner_email = req_string(body, "ownerEmail")?;
    if !is_email(&owner_email) {
        return Err(ApiError::bad("ownerEmail must be an email"));
    }
    max_len("ownerEmail", &owner_email, 254)?;
    let owner_phone = opt_string(body, "ownerPhone", 30)?;
    let owner_name = opt_string(body, "ownerName", 80)?;
    // Signup password hash: format-checked, then dropped. Legacy
    // Node bcrypt ($2[aby]$) and current BA scrypt (saltHex:keyHex,
    // 32:128 hex) both accepted — identity is central either way.
    let password_hash = req_string(body, "passwordHash")?;
    let bcrypt_ok = password_hash.len() > 4
        && password_hash.starts_with("$2")
        && matches!(password_hash.as_bytes()[2], b'a' | b'b' | b'y')
        && password_hash.as_bytes()[3] == b'$';
    let scrypt_ok = password_hash.split_once(':').is_some_and(|(salt, key)| {
        salt.len() == 32
            && key.len() == 128
            && salt.bytes().all(|b| b.is_ascii_hexdigit())
            && key.bytes().all(|b| b.is_ascii_hexdigit())
    });
    if !bcrypt_ok && !scrypt_ok {
        return Err(ApiError::bad(
            "passwordHash must match /^\\$2[aby]\\$/ regular expression",
        ));
    }
    drop(password_hash);
    let canonical_domain = opt_string(body, "canonicalDomain", 300)?;
    let delivery_charges = parse_delivery_charges(body)?;
    Ok(ProvisionInput {
        tenant_id,
        slug,
        name,
        owner_email,
        owner_phone,
        owner_name,
        canonical_domain,
        delivery_charges,
    })
}

/// Validated OwnerPasswordResetDto.
pub fn validate_owner_reset(body: &Value) -> Result<(String, String, String), ApiError> {
    let tenant_id = req_string(body, "tenantId")?;
    if tenant_id.parse::<uuid::Uuid>().is_err() {
        return Err(ApiError::bad("tenantId must be a UUID"));
    }
    let slug = req_string(body, "slug")?;
    if !valid_slug(&slug) {
        return Err(ApiError::bad(
            "slug must match /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/ regular expression",
        ));
    }
    let email = req_string(body, "email")?;
    if !is_email(&email) {
        return Err(ApiError::bad("email must be an email"));
    }
    Ok((tenant_id, slug, email))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn validators_and_topo() {
        assert!(valid_slug("my-shop1"));
        assert!(!valid_slug("-shop"));
        assert!(!valid_slug("ab"));
        assert!(valid_table("OrderItem"));
        assert!(!valid_table("1Bad"));
        assert!(valid_cursor("(0,12)"));
        assert!(!valid_cursor("0,12"));
        let names = vec!["B".into(), "A".into(), "C".into()];
        let edges = vec![("B".into(), "A".into()), ("C".into(), "B".into())];
        assert_eq!(topo_order(&names, &edges), vec!["A", "B", "C"]);
        let cycle = vec![("A".into(), "B".into()), ("B".into(), "A".into())];
        assert_eq!(topo_order(&names, &cycle), vec!["C", "A", "B"]);
    }

    #[test]
    fn provision_dto_validation() {
        let good = serde_json::json!({
            "tenantId": "11111111-1111-4111-8111-111111111111",
            "slug": "my-shop",
            "name": "My Shop",
            "ownerEmail": "owner@example.com",
            "passwordHash": "$2b$10$abcdefghijklmnopqrstuv",
        });
        let input = validate_provision(&good).unwrap();
        assert_eq!(input.slug, "my-shop");
        // No confirmed charges: bootstrap must seed no rate.
        assert_eq!(input.delivery_charges, None);
        let mut confirmed = good.clone();
        confirmed["deliveryChargeInsideDhaka"] = serde_json::json!(0);
        confirmed["deliveryChargeOutsideDhaka"] = serde_json::json!(120);
        assert_eq!(
            validate_provision(&confirmed).unwrap().delivery_charges,
            Some(("0".to_string(), "120".to_string()))
        );
        let mut half = good.clone();
        half["deliveryChargeInsideDhaka"] = serde_json::json!(60);
        assert!(validate_provision(&half).is_err());
        let mut negative = good.clone();
        negative["deliveryChargeInsideDhaka"] = serde_json::json!(-1);
        negative["deliveryChargeOutsideDhaka"] = serde_json::json!(120);
        assert!(validate_provision(&negative).is_err());
        // Current BA scrypt hash (saltHex:keyHex) accepted too.
        let mut scrypt = good.clone();
        scrypt["passwordHash"] =
            serde_json::json!(format!("{}:{}", "a".repeat(32), "b".repeat(128)));
        assert!(validate_provision(&scrypt).is_ok());
        let mut bad_hash = good.clone();
        bad_hash["passwordHash"] = serde_json::json!("plaintext");
        assert!(validate_provision(&bad_hash).is_err());
        let mut bad_email = good.clone();
        bad_email["ownerEmail"] = serde_json::json!("not-an-email");
        assert!(validate_provision(&bad_email).is_err());
        let mut long_name = good.clone();
        long_name["name"] = serde_json::json!("x".repeat(81));
        assert!(validate_provision(&long_name).is_err());
        assert!(
            validate_owner_reset(&serde_json::json!({
                "tenantId": "11111111-1111-4111-8111-111111111111",
                "slug": "my-shop",
                "email": "owner@example.com",
            }))
            .is_ok()
        );
    }
}
