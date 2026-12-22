//! Platform proxy client (Node billing.service.ts platformFetch; correlation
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
            "Billing is not configured for this workspace (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)",
        )));
    }
    Ok((base.trim_end_matches('/').to_string(), secret))
}

fn client() -> Result<reqwest::Client, ApiError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| ApiError(HttpError::new(502, "Platform billing request failed")))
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
        .map_err(|_| ApiError(HttpError::new(502, "Platform billing request failed")))?;
    let status = res.status().as_u16();
    let parsed = res.json::<Value>().await.unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let message = parsed
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("Platform billing request failed ({status})"));
        return Err(ApiError(HttpError::new(status, message)));
    }
    Ok(parsed)
}

/// Invoice PDF bytes + filename (Node invoicePdf stream leg;
/// buffered here, same status/message contract).
pub(super) async fn platform_pdf(
    tenant: uuid::Uuid,
    invoice_id: uuid::Uuid,
) -> Result<(Vec<u8>, String), ApiError> {
    let (base, secret) = platform_base()?;
    let res = client()?
        .get(format!(
            "{base}/internal/tenants/{tenant}/invoices/{invoice_id}/pdf"
        ))
        .header("x-platform-service-token", &secret)
        .send()
        .await
        .map_err(|_| ApiError(HttpError::new(502, "Invoice PDF failed")))?;
    let status = res.status().as_u16();
    if !(200..300).contains(&status) {
        let parsed = res.json::<Value>().await.unwrap_or(Value::Null);
        let message = parsed
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("Invoice PDF failed ({status})"));
        return Err(ApiError(HttpError::new(status, message)));
    }
    let filename = res
        .headers()
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split("filename=\"").nth(1))
        .and_then(|v| v.split('"').next())
        .map(str::to_string)
        .unwrap_or_else(|| format!("invoice-{invoice_id}.pdf"));
    let bytes = res
        .bytes()
        .await
        .map_err(|_| ApiError(HttpError::new(503, "Invoice PDF had no body")))?;
    if bytes.is_empty() {
        return Err(ApiError(HttpError::new(503, "Invoice PDF had no body")));
    }
    Ok((bytes.to_vec(), filename))
}
