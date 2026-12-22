//! Platform proxy client (Node tenant-subscription.service.ts platformFetch; correlation
//! headers not ported, same gap as tenant_domains).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use std::time::Duration;

fn platform_base() -> Result<(String, String), ApiError> {
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if base.is_empty() || secret.is_empty() {
        return Err(ApiError(HttpError::new(
            503,
            "Subscription plans are not configured for this workspace (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)",
        )));
    }
    Ok((base.trim_end_matches('/').to_string(), secret))
}

fn client() -> Result<reqwest::Client, ApiError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| ApiError(HttpError::new(502, "Platform subscription request failed")))
}

/// Forward to platform `path`; platform errors pass through
/// status + message intact (Node HttpException(message, status)).
pub(super) async fn platform_fetch(
    path: &str,
    method: reqwest::Method,
    body: Option<Value>,
) -> Result<Value, ApiError> {
    let (base, secret) = platform_base()?;
    let mut req = client()?
        .request(method, format!("{base}{path}"))
        .header("x-platform-service-token", &secret);
    if let Some(body) = body {
        req = req
            .header("content-type", "application/json")
            .body(body.to_string());
    }
    let res = req
        .send()
        .await
        .map_err(|_| ApiError(HttpError::new(502, "Platform subscription request failed")))?;
    let status = res.status().as_u16();
    let parsed = res.json::<Value>().await.unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let message = parsed
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("Platform subscription request failed ({status})"));
        return Err(ApiError(HttpError::new(status, message)));
    }
    Ok(parsed)
}
