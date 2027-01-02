//! External legs of the provisioning run: central-auth identity
//! ensure, tenant-backend bootstrap/rollback, ready probe.
//! Secrets travel only in internal service-token request bodies;
//! never logged or returned.

use std::time::Duration;

use serde_json::{Value, json};

use super::provisioning::TenantRef;
use crate::proxy;

const FETCH_TIMEOUT: Duration = Duration::from_millis(120_000);

fn auth_base() -> String {
    std::env::var("AUTH_INTERNAL_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("AUTH_SERVICE_URL")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "http://auth:4200".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// One internal auth call. Err text is Node's CentralAuthClient
/// shape; the password (when in the body) is never echoed.
pub(super) async fn auth_call(
    method: &str,
    path: &str,
    body: Option<&Value>,
    expected: u16,
    action: &str,
) -> Result<Option<Value>, String> {
    let Some(secret) = proxy::internal_secret() else {
        return Err(
            "INTERNAL_SERVICE_SECRET is not configured; central auth is unavailable".to_string(),
        );
    };
    let url = format!("{}{path}", auth_base());
    let response = proxy::forward(
        method,
        &url,
        &[("x-platform-service-token", secret)],
        body.map(|b| b.to_string().into_bytes()),
        Duration::from_millis(10_000),
    )
    .await
    .map_err(|e| format!("Central auth service unavailable: {e}"))?;
    if response.status == 404 && expected == 200 {
        return Ok(None);
    }
    if response.status == expected {
        return Ok(Some(
            serde_json::from_slice(&response.body).unwrap_or(Value::Null),
        ));
    }
    if response.status >= 500 {
        return Err(format!(
            "Central auth service error while trying to {action} (HTTP {})",
            response.status
        ));
    }
    let parsed: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
    let message = parsed
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| parsed.get("error").and_then(Value::as_str))
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {}", response.status));
    Err(format!("Failed to {action}: {message}"))
}

/// Central identity lookup by email (None = no account yet).
/// Used as a preflight BEFORE any tenant/signup write so an
/// existing account is never silently given a different
/// password expectation (the supplied password used to be
/// ignored for existing users while the UI promised it).
pub async fn lookup_owner_identity(email: &str) -> Result<Option<Value>, String> {
    let email = email.trim().to_lowercase();
    auth_call(
        "GET",
        &format!(
            "/internal/users/by-email?email={}",
            proxy::encode_component(&email)
        ),
        None,
        200,
        "fetch central user by email",
    )
    .await
}

/// Create-tenant identity decision (pure, unit-tested):
/// existing account + supplied password is a conflict, never a
/// silent ignore and never an operator password takeover;
/// existing-account mode requires the account to really exist.
pub fn identity_create_decision(
    exists: bool,
    password_supplied: bool,
    existing_account_mode: bool,
) -> Result<(), &'static str> {
    match (exists, password_supplied, existing_account_mode) {
        (true, true, _) => Err(
            "This email already has an EcoMate account. Its password will not be changed here: create the tenant for the existing account (owner signs in with their current password) or reset the password separately.",
        ),
        (false, _, true) => Err(
            "No EcoMate account exists for this email yet. Set an owner password to create the account with the tenant.",
        ),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod identity_tests {
    use super::identity_create_decision;
    #[test]
    fn existing_account_password_never_silently_ignored() {
        assert!(identity_create_decision(true, true, false).is_err());
        assert!(identity_create_decision(true, false, true).is_ok());
        assert!(identity_create_decision(false, true, false).is_ok());
        assert!(identity_create_decision(false, false, true).is_err());
        assert!(identity_create_decision(true, false, false).is_ok());
    }
}

/// Ensure the owner's central identity: BA user (by email) + org
/// whose id IS the tenant id + owner member row. Password is set
/// only when creating the user, or when an operator explicitly
/// supplies one via repair — never silently overwritten.
pub async fn ensure_owner_identity(
    tenant: &TenantRef,
    owner_email: &str,
    owner_password: Option<&str>,
    set_password_if_exists: bool,
) -> Result<(String, String), String> {
    let email = owner_email.trim().to_lowercase();
    let existing = lookup_owner_identity(&email).await?;
    let user_id = match existing {
        None => {
            let mut body = json!({
                "email": email,
                "name": format!("{} Owner", tenant.name),
                "emailVerified": true,
            });
            if let Some(pw) = owner_password {
                body["password"] = json!(pw);
            }
            let created = auth_call(
                "POST",
                "/internal/users",
                Some(&body),
                201,
                "create central user",
            )
            .await?
            .unwrap_or(Value::Null);
            created
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "Failed to create central user: no id returned".to_string())?
        }
        Some(user) => {
            let id = user
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "Failed to fetch central user by email: no id".to_string())?;
            if let Some(pw) = owner_password.filter(|_| set_password_if_exists) {
                auth_call(
                    "PATCH",
                    &format!("/internal/users/{}", proxy::encode_component(&id)),
                    Some(&json!({ "password": pw, "emailVerified": true })),
                    200,
                    "update central user",
                )
                .await?;
            } else if user.get("emailVerified").and_then(Value::as_bool) != Some(true) {
                auth_call(
                    "PATCH",
                    &format!("/internal/users/{}", proxy::encode_component(&id)),
                    Some(&json!({ "emailVerified": true })),
                    200,
                    "update central user",
                )
                .await?;
            }
            id
        }
    };
    let org = auth_call(
        "POST",
        "/internal/organizations/provision",
        Some(&json!({
            "organizationId": tenant.id.to_string(),
            "userId": user_id,
            "name": tenant.name,
            "slug": tenant.slug,
        })),
        201,
        "provision organization",
    )
    .await?
    .unwrap_or(Value::Null);
    let org_id = org
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| tenant.id.to_string());
    Ok((user_id, org_id))
}

/// Tenant-backend bootstrap seed (internal provisioning endpoint).
pub(super) async fn bootstrap(
    tenant: &TenantRef,
    owner_email: &str,
    owner_phone: Option<&str>,
    password_hash: &str,
    host: &str,
) -> Result<(), String> {
    let Some(secret) = proxy::internal_secret() else {
        return Err(
            "INTERNAL_SERVICE_SECRET is not configured; tenant bootstrap is unavailable"
                .to_string(),
        );
    };
    let body = json!({
        "tenantId": tenant.id.to_string(),
        "slug": tenant.slug,
        "name": tenant.name,
        "ownerEmail": owner_email,
        "ownerPhone": owner_phone,
        "ownerName": format!("{} Owner", tenant.name),
        "passwordHash": password_hash,
        "canonicalDomain": format!("https://{host}"),
    });
    let url = format!("{}/internal/provisioning", proxy::api_base());
    let response = proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        Some(body.to_string().into_bytes()),
        FETCH_TIMEOUT,
    )
    .await
    .map_err(|e| format!("tenant bootstrap failed: {e}"))?;
    if (200..300).contains(&response.status) {
        Ok(())
    } else {
        let text = String::from_utf8_lossy(&response.body);
        Err(format!(
            "tenant bootstrap HTTP {}{}",
            response.status,
            if text.is_empty() {
                String::new()
            } else {
                format!(": {}", text.chars().take(300).collect::<String>())
            }
        ))
    }
}

pub(super) async fn rollback_seed(tenant: &TenantRef) -> Option<String> {
    let secret = proxy::internal_secret()?;
    let url = format!("{}/internal/provisioning/rollback", proxy::api_base());
    let body = json!({ "tenantId": tenant.id.to_string(), "slug": tenant.slug });
    match proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        Some(body.to_string().into_bytes()),
        FETCH_TIMEOUT,
    )
    .await
    {
        Ok(r) if (200..300).contains(&r.status) => None,
        Ok(r) => Some(format!("HTTP {}", r.status)),
        Err(e) => Some(e),
    }
}

/// Probe the public storefront + admin until both answer (<500).
/// Retries cover DNS, on-demand TLS and cold first-hit. The
/// `TENANT_NOT_READY` prefix marks the seeded-but-warming case.
pub(super) async fn probe_ready(host: &str) -> Result<(), String> {
    if std::env::var("PROVISIONING_READY_PROBE").as_deref() == Ok("off") {
        return Ok(());
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(90);
    let mut last = "no attempt".to_string();
    while std::time::Instant::now() < deadline {
        let mut ok = true;
        for path in ["/", "/admin/"] {
            match proxy::forward(
                "GET",
                &format!("https://{host}{path}"),
                &[],
                None,
                Duration::from_secs(10),
            )
            .await
            {
                Ok(r) if r.status < 500 => {}
                Ok(r) => {
                    last = format!("{path} HTTP {}", r.status);
                    ok = false;
                    break;
                }
                Err(e) => {
                    last = e;
                    ok = false;
                    break;
                }
            }
        }
        if ok {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    Err(format!(
        "TENANT_NOT_READY: Tenant host {host} not ready yet ({last})"
    ))
}
