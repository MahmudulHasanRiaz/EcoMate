//! Central-auth legs for provisioning (Node central-auth.client
//! getCentralUserByEmail + requestCentralPasswordReset).
//! Secrets: the service token travels only in its header; never
//! logged or returned.

use std::time::Duration;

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

fn client() -> Result<reqwest::Client, ApiError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| ApiError::service_unavailable("Central auth service unavailable: client init"))
}

fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Node getCentralUserByEmail: 404 = null, other failures throw
/// (bootstrap swallows to null). Returns the central user id.
pub(super) async fn central_user_id_by_email(email: &str) -> Result<Option<String>, ApiError> {
    let url = format!(
        "{}/internal/users/by-email?email={}",
        base_url(),
        encode_component(email)
    );
    let mut request = client()?
        .get(&url)
        .header(reqwest::header::ACCEPT, "application/json");
    if let Ok(secret) = std::env::var("INTERNAL_SERVICE_SECRET")
        && !secret.is_empty()
    {
        request = request.header("x-platform-service-token", secret);
    }
    let response = request.send().await.map_err(|e| {
        ApiError::service_unavailable(format!(
            "Central auth service unavailable: {}",
            e.without_url()
        ))
    })?;
    let status = response.status().as_u16();
    if status == 404 {
        return Ok(None);
    }
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if status != 200 {
        if status >= 500 {
            return Err(ApiError::service_unavailable(format!(
                "Central auth service error while trying to fetch central user by email (HTTP {status})"
            )));
        }
        let message = body["error"]
            .as_str()
            .or_else(|| body["message"].as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(ApiError::service_unavailable(format!(
            "Failed to fetch central user by email: {message}"
        )));
    }
    Ok(body["id"].as_str().map(str::to_string))
}

/// Origin scheme for a tenant host: http only for localhost.
pub(super) fn host_origin(host: &str) -> String {
    let hostname = host.split(':').next().unwrap_or_default();
    let scheme = if hostname == "localhost" || hostname == "127.0.0.1" {
        "http"
    } else {
        "https"
    };
    format!("{scheme}://{host}")
}

/// Reset-code endpoint on central auth. The console promises a
/// 6-digit code, which is the email-OTP flow
/// (`/email-otp/request-password-reset`); the old
/// `/forget-password` path has no route in Rust auth and fell
/// into the 501 fallback, surfacing here as 503.
pub(super) fn password_reset_url(base: &str) -> String {
    format!("{base}/api/better-auth/email-otp/request-password-reset")
}

/// Node requestCentralPasswordReset: 200/204/404 success, 400
/// surfaces the auth message, anything else 503.
pub(super) async fn request_password_reset(
    email: &str,
    host: Option<&str>,
) -> Result<(), ApiError> {
    let url = password_reset_url(&base_url());
    let mut request = client()?
        .post(&url)
        .header(reqwest::header::ACCEPT, "application/json")
        .json(&json!({ "email": email }));
    if let Some(host) = host.filter(|h| !h.is_empty()) {
        request = request
            .header(reqwest::header::HOST, host)
            .header(reqwest::header::ORIGIN, host_origin(host));
    }
    let response = request.send().await.map_err(|e| {
        ApiError::service_unavailable(format!(
            "Central auth service unavailable: {}",
            e.without_url()
        ))
    })?;
    let status = response.status().as_u16();
    match status {
        200 | 204 | 404 => Ok(()),
        400 => {
            let body: Value = response.json().await.unwrap_or(Value::Null);
            Err(ApiError::bad(
                body["message"]
                    .as_str()
                    .unwrap_or("Password reset request failed")
                    .to_string(),
            ))
        }
        _ => Err(ApiError::service_unavailable(format!(
            "Central auth service error (HTTP {status})"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_scheme_rules() {
        assert_eq!(host_origin("shop.example.com"), "https://shop.example.com");
        assert_eq!(host_origin("localhost:4000"), "http://localhost:4000");
        assert_eq!(host_origin("127.0.0.1:4000"), "http://127.0.0.1:4000");
        assert_eq!(encode_component("a+b@example.com"), "a%2Bb%40example.com");
        // Regression: /forget-password is not a Rust auth route
        // (501 fallback -> owner reset HTTP 503 in console).
        assert_eq!(
            password_reset_url("http://auth:4200"),
            "http://auth:4200/api/better-auth/email-otp/request-password-reset"
        );
    }
}
