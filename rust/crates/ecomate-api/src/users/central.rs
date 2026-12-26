//! Central-auth internal client legs for users (wave 28; Node
//! CentralAuthClient createCentralUser / updateCentralUser /
//! deleteCentralUser / listOrganizationMembersInternal).
//! Secret from INTERNAL_SERVICE_SECRET, header
//! x-platform-service-token, never logged/returned. Absent
//! secret = named conditional 501 seam before any write
//! (hr::central precedent).

use std::collections::HashMap;
use std::time::Duration;

use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto::ApiError;

fn base_url() -> String {
    let raw = std::env::var("AUTH_INTERNAL_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            std::env::var("AUTH_SERVICE_URL")
                .ok()
                .filter(|v| !v.is_empty())
        })
        .unwrap_or_else(|| "http://auth:4200".to_string());
    raw.trim_end_matches('/').to_string()
}

fn secret() -> Option<String> {
    std::env::var("INTERNAL_SERVICE_SECRET")
        .ok()
        .filter(|v| !v.is_empty())
}

pub fn seam_err() -> ApiError {
    ApiError::not_implemented(
        "users central-auth seam (INTERNAL_SERVICE_SECRET absent; \
         central user / org membership legs cannot run)",
    )
}

fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn request(
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<(u16, Value), ApiError> {
    let Some(secret) = secret() else {
        return Err(seam_err());
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| ApiError(HttpError::internal()))?;
    let mut req = client
        .request(method, format!("{}{path}", base_url()))
        .header("x-platform-service-token", secret)
        .header(reqwest::header::ACCEPT, "application/json");
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.map_err(|e| {
        ApiError(HttpError::new(
            503,
            format!("Central auth service unavailable: {e}"),
        ))
    })?;
    let status = res.status().as_u16();
    let json = res.json::<Value>().await.unwrap_or(Value::Null);
    Ok((status, json))
}

/// Node assertInternalOk.
fn assert_ok(status: u16, body: &Value, expected: &[u16], action: &str) -> Result<(), ApiError> {
    if expected.contains(&status) {
        return Ok(());
    }
    if status == 501 {
        return Err(ApiError::not_implemented(format!(
            "users central-auth leg ({action}: internal endpoint not implemented in Rust auth yet)"
        )));
    }
    if status >= 500 {
        return Err(ApiError(HttpError::new(
            503,
            format!("Central auth service error while trying to {action} (HTTP {status})"),
        )));
    }
    let message = body["error"]
        .as_str()
        .or_else(|| body["message"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {status}"));
    // Client-shaped upstream refusals (duplicate email etc.)
    // surface with their status; the rest is a saga failure.
    if matches!(status, 400 | 409 | 422) {
        return Err(ApiError(HttpError::new(status, message)));
    }
    Err(ApiError(HttpError::new(
        500,
        format!("Failed to {action}: {message}"),
    )))
}

/// POST /internal/users — create central user + org membership.
/// Returns the central user id.
pub async fn create_user(
    email: &str,
    password: Option<&str>,
    name: &str,
    organization_id: &str,
    org_role: Option<&str>,
) -> Result<String, ApiError> {
    let (status, body) = request(
        reqwest::Method::POST,
        "/internal/users",
        Some(json!({
            "email": email,
            "password": password,
            "name": name,
            "organizationId": organization_id,
            "orgRole": org_role,
        })),
    )
    .await?;
    assert_ok(status, &body, &[200, 201], "create central user")?;
    body["id"]
        .as_str()
        .or_else(|| body["user"]["id"].as_str())
        .map(str::to_string)
        .ok_or_else(|| ApiError(HttpError::internal()))
}

/// PATCH /internal/users/:id — partial sync. Only present keys
/// are sent; `orgRole: null` (explicit) removes membership.
pub async fn patch_user(id: &str, patch: Value) -> Result<(), ApiError> {
    let (status, body) = request(
        reqwest::Method::PATCH,
        &format!("/internal/users/{}", enc(id)),
        Some(patch),
    )
    .await?;
    assert_ok(status, &body, &[200], "update central user")
}

/// DELETE /internal/users/:id. Already-gone (404) is success:
/// the saga goal state is reached either way.
pub async fn delete_user(id: &str) -> Result<(), ApiError> {
    let (status, body) = request(
        reqwest::Method::DELETE,
        &format!("/internal/users/{}", enc(id)),
        None,
    )
    .await?;
    assert_ok(status, &body, &[200, 204, 404], "delete central user")
}

/// Bulk member roles, fail-closed (role filter / owner checks
/// must never guess). Absent secret = named 501 seam.
pub async fn member_roles(org_id: &str) -> Result<HashMap<String, String>, ApiError> {
    if secret().is_none() {
        return Err(seam_err());
    }
    let path = format!("/internal/memberships?organizationId={}", enc(org_id));
    let (status, body) = request(reqwest::Method::GET, &path, None).await?;
    assert_ok(status, &body, &[200], "list organization members")?;
    Ok(body["members"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|m| {
            Some((
                m["userId"].as_str()?.to_string(),
                m["role"].as_str()?.to_string(),
            ))
        })
        .collect())
}

/// POST /internal/mfa/reset — admin MFA reset leg (deletes
/// twoFactor, clears twoFactorEnabled, revokes sessions, emails
/// the user; all central-side).
pub async fn reset_mfa(user_id: &str, email: &str, actor_id: &str) -> Result<Value, ApiError> {
    let (status, body) = request(
        reqwest::Method::POST,
        "/internal/mfa/reset",
        Some(json!({
            "userId": user_id,
            "email": email,
            "actorId": actor_id,
        })),
    )
    .await?;
    assert_ok(status, &body, &[200], "reset central MFA")?;
    Ok(body)
}

/// POST /internal/users/activity — bulk real `lastActiveAt` +
/// `twoFactorEnabled`. BEST-EFFORT (unlike member_roles): any
/// failure returns no rows and the caller renders null/—, so an
/// enrichment outage never blanks the users list.
pub async fn users_activity(ids: &[String], emails: &[String]) -> Vec<Value> {
    if secret().is_none() || (ids.is_empty() && emails.is_empty()) {
        return Vec::new();
    }
    let Ok((status, body)) = request(
        reqwest::Method::POST,
        "/internal/users/activity",
        Some(json!({ "ids": ids, "emails": emails })),
    )
    .await
    else {
        return Vec::new();
    };
    if status != 200 {
        return Vec::new();
    }
    body["users"].as_array().cloned().unwrap_or_default()
}
