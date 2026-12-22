//! Central-auth internal client legs for HR employee saga
//! (Node CentralAuthClient getCentralUserById /
//! updateCentralUser / searchCentralUsers /
//! getMemberRoleInternal / listOrganizationMembersInternal).
//! Secret from INTERNAL_SERVICE_SECRET, header
//! x-platform-service-token, never logged/returned. Absent
//! secret = named conditional 501 seam (task rule), before
//! any write; display-role bulk lookup stays fail-soft.

use std::collections::HashMap;
use std::time::Duration;

use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto::ApiError;

pub struct CentralUser {
    pub id: String,
    pub name: String,
    pub email: String,
}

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
    ApiError::not_yet(
        "central-auth saga seam (INTERNAL_SERVICE_SECRET absent; \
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
fn assert_ok(status: u16, body: &Value, expected: u16, action: &str) -> Result<(), ApiError> {
    if status == expected {
        return Ok(());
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
    Err(ApiError(HttpError::new(
        500,
        format!("Failed to {action}: {message}"),
    )))
}

pub async fn get_user(id: &str) -> Result<Option<CentralUser>, ApiError> {
    let (status, body) = request(
        reqwest::Method::GET,
        &format!("/internal/users/{}", enc(id)),
        None,
    )
    .await?;
    if status == 404 {
        return Ok(None);
    }
    assert_ok(status, &body, 200, "fetch central user")?;
    Ok(Some(CentralUser {
        id: body["id"].as_str().unwrap_or(id).to_string(),
        name: body["name"].as_str().unwrap_or_default().to_string(),
        email: body["email"].as_str().unwrap_or_default().to_string(),
    }))
}

/// PATCH org membership role; org_role None removes membership.
pub async fn update_user_org(
    id: &str,
    organization_id: &str,
    org_role: Option<&str>,
) -> Result<(), ApiError> {
    let (status, body) = request(
        reqwest::Method::PATCH,
        &format!("/internal/users/{}", enc(id)),
        Some(json!({"organizationId": organization_id, "orgRole": org_role})),
    )
    .await?;
    assert_ok(status, &body, 200, "update central user")
}

pub async fn search_users(query: &str) -> Result<Vec<CentralUser>, ApiError> {
    let (status, body) = request(
        reqwest::Method::GET,
        &format!("/internal/users/search?q={}&limit=20", enc(query)),
        None,
    )
    .await?;
    assert_ok(status, &body, 200, "search central users")?;
    Ok(body["users"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|u| {
            Some(CentralUser {
                id: u["id"].as_str()?.to_string(),
                name: u["name"].as_str().unwrap_or_default().to_string(),
                email: u["email"].as_str().unwrap_or_default().to_string(),
            })
        })
        .collect())
}

/// Node getMemberRoleInternal: fail-closed. Absent secret =
/// named 501 seam (task rule) instead of Node 503.
pub async fn member_role(org_id: &str, user_id: &str) -> Result<Option<String>, ApiError> {
    if secret().is_none() {
        return Err(seam_err());
    }
    let path = format!(
        "/internal/membership?organizationId={}&userId={}",
        enc(org_id),
        enc(user_id)
    );
    let (status, body) = match request(reqwest::Method::GET, &path, None).await {
        Ok(v) => v,
        Err(_) => {
            return Err(ApiError(HttpError::new(
                503,
                "Central auth service cannot resolve org membership \
                 (missing INTERNAL_SERVICE_SECRET or auth-service \
                 predates /internal/membership)",
            )));
        }
    };
    match status {
        200 => Ok(body["role"].as_str().map(str::to_string)),
        404 => Err(ApiError(HttpError::new(
            503,
            "Central auth service cannot resolve org membership \
             (missing INTERNAL_SERVICE_SECRET or auth-service \
             predates /internal/membership)",
        ))),
        _ => Err(ApiError(HttpError::new(
            503,
            "Central auth service unavailable",
        ))),
    }
}

/// Bulk member roles, fail-soft for display (Node
/// listMemberRolesSafe): any failure = empty map.
pub async fn member_roles_safe(org_id: &str) -> HashMap<String, String> {
    if secret().is_none() {
        return HashMap::new();
    }
    let path = format!("/internal/memberships?organizationId={}", enc(org_id));
    let Ok((200, body)) = request(reqwest::Method::GET, &path, None).await else {
        return HashMap::new();
    };
    body["members"]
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
        .collect()
}
