//! Tenant-backend / central-auth external legs (Node fetch calls
//! in tenant-lifecycle, external-stores, impersonation,
//! tenant-refresh). Secrets travel only in the service-token
//! header to the internal service; never logged or returned.
//! Impersonation URL is Node's one-time token return: returned to
//! the operator exactly once, never logged.

use std::time::Duration;

use serde_json::{Value, json};
use uuid::Uuid;

use crate::error::ApiError;
use crate::proxy;
use ecomate_core::error::HttpError;

fn bad_gateway(msg: String) -> ApiError {
    ApiError(HttpError::new(502, msg))
}

/// POST JSON to tenant backend internal surface with service token.
/// Err message prefix is Node's per-operation text.
pub async fn backend_post(
    path: &str,
    body: &Value,
    timeout: Duration,
    unavailable_msg: &str,
    failure_prefix: &str,
) -> Result<Value, ApiError> {
    let Some(secret) = proxy::internal_secret() else {
        return Err(bad_gateway(unavailable_msg.to_string()));
    };
    let url = format!("{}{}", proxy::api_base(), path);
    let response = proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        Some(body.to_string().into_bytes()),
        timeout,
    )
    .await
    .map_err(|e| bad_gateway(format!("{failure_prefix}: {e}")))?;
    if !(200..300).contains(&response.status) {
        return Err(bad_gateway(format!(
            "{failure_prefix}: HTTP {}",
            response.status
        )));
    }
    Ok(serde_json::from_slice(&response.body).unwrap_or(Value::Null))
}

/// Owner password reset trigger (Node resetOwnerPassword fetch).
pub async fn reset_owner_password(
    tenant_id: Uuid,
    slug: &str,
    email: &str,
) -> Result<(), ApiError> {
    // Node error shape: `Owner password reset failed: tenant owner
    // reset HTTP <status>` / transport message.
    let Some(secret) = proxy::internal_secret() else {
        return Err(bad_gateway(
            "INTERNAL_SERVICE_SECRET is not configured; owner reset is unavailable".to_string(),
        ));
    };
    let url = format!(
        "{}/internal/provisioning/owner-password-reset",
        proxy::api_base()
    );
    let body = json!({"tenantId": tenant_id, "slug": slug, "email": email});
    let response = proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        Some(body.to_string().into_bytes()),
        Duration::from_millis(30_000),
    )
    .await
    .map_err(|e| bad_gateway(format!("Owner password reset failed: {e}")))?;
    if !(200..300).contains(&response.status) {
        return Err(bad_gateway(format!(
            "Owner password reset failed: tenant owner reset HTTP {}",
            response.status
        )));
    }
    Ok(())
}

/// External-store identity release (Node releaseTenantStoreIdentity;
/// throws BEFORE the binding delete so unbind retries cleanly).
pub async fn release_store_identity(
    tenant_id: Uuid,
    store_id: Uuid,
    slug: &str,
) -> Result<(), ApiError> {
    let Some(secret) = proxy::internal_secret() else {
        return Err(bad_gateway(
            "INTERNAL_SERVICE_SECRET is not configured; external-store force-unbind is unavailable"
                .to_string(),
        ));
    };
    let url = format!(
        "{}/internal/stores/{store_id}/release-identity",
        proxy::api_base()
    );
    let body = json!({"tenantId": tenant_id, "slug": slug});
    let response = proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        Some(body.to_string().into_bytes()),
        Duration::from_millis(30_000),
    )
    .await
    .map_err(|e| bad_gateway(format!("Store identity release failed: {e}")))?;
    if !(200..300).contains(&response.status) {
        return Err(bad_gateway(format!(
            "Store identity release failed: store identity release HTTP {}",
            response.status
        )));
    }
    Ok(())
}

/// Tenant-data purge fetch (Node purgeTenant backend leg, 120s).
pub async fn purge_backend(tenant_id: Uuid, slug: &str) -> Result<Value, ApiError> {
    let Some(secret) = proxy::internal_secret() else {
        return Err(bad_gateway(
            "INTERNAL_SERVICE_SECRET is not configured; tenant purge is unavailable".to_string(),
        ));
    };
    let url = format!("{}/internal/provisioning/purge", proxy::api_base());
    let body = json!({"tenantId": tenant_id, "slug": slug});
    let response = proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        Some(body.to_string().into_bytes()),
        Duration::from_millis(120_000),
    )
    .await
    .map_err(|e| bad_gateway(format!("Tenant data purge failed: {e}")))?;
    if !(200..300).contains(&response.status) {
        return Err(bad_gateway(format!(
            "Tenant data purge failed: tenant purge HTTP {}",
            response.status
        )));
    }
    Ok(serde_json::from_slice(&response.body).unwrap_or(Value::Null))
}

/// Best-effort registry refresh after purge (Node
/// notifyBackendRegistryRefresh; never throws).
pub async fn notify_registry_refresh(slug: &str) {
    let Some(secret) = proxy::internal_secret() else {
        return;
    };
    let url = format!("{}/internal/tenants/registry/refresh", proxy::api_base());
    match proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        None,
        Duration::from_millis(5_000),
    )
    .await
    {
        Ok(r) if (200..300).contains(&r.status) => {}
        Ok(r) => tracing::warn!(
            slug,
            status = r.status,
            "backend registry refresh failed; next poll will pick it up"
        ),
        Err(e) => tracing::warn!(
            slug,
            error = %e,
            "backend registry refresh failed; next poll will pick it up"
        ),
    }
}

/// Best-effort entitlement refresh push (Node TenantRefreshService;
/// note its apiBase does NOT append /api). Never fatal.
pub async fn push_refresh(slug: &str) {
    let Some(secret) = proxy::internal_secret() else {
        tracing::warn!(
            slug,
            "entitlement refresh push skipped: INTERNAL_SERVICE_SECRET not configured"
        );
        return;
    };
    let base = std::env::var("TENANT_BACKEND_URL")
        .unwrap_or_else(|_| "http://tenant-api:4000/api".to_string())
        .trim_end_matches('/')
        .to_string();
    let url = format!("{base}/entitlements/refresh");
    match proxy::forward(
        "POST",
        &url,
        &[("x-platform-service-token", secret)],
        None,
        Duration::from_millis(5_000),
    )
    .await
    {
        Ok(r) if (200..300).contains(&r.status) => {}
        Ok(r) => tracing::warn!(slug, status = r.status, "entitlement refresh push failed"),
        Err(e) => tracing::warn!(slug, error = %e, "entitlement refresh push failed"),
    }
}

/// Impersonation issue (Node CentralAuthClient.issueImpersonation):
/// operator session headers forwarded verbatim; non-2xx below 500
/// forwarded as-is, 5xx/transport = 503. Returns the issued body
/// (contains the one-time URL; caller returns it, never logs it).
pub async fn issue_impersonation(
    tenant_id: Uuid,
    cookie: Option<&str>,
    host: Option<&str>,
    origin: Option<&str>,
) -> Result<Value, ApiError> {
    let base = std::env::var("AUTH_INTERNAL_URL")
        .or_else(|_| std::env::var("AUTH_SERVICE_URL"))
        .unwrap_or_else(|_| "http://auth:4200".to_string())
        .trim_end_matches('/')
        .to_string();
    let mut headers: Vec<(&str, String)> = vec![("accept", "application/json".to_string())];
    if let Some(cookie) = cookie {
        headers.push(("cookie", cookie.to_string()));
    }
    if let Some(host) = host {
        headers.push(("host", host.to_string()));
    }
    if let Some(origin) = origin {
        headers.push(("origin", origin.to_string()));
    }
    if let Some(secret) = proxy::internal_secret() {
        headers.push(("x-platform-service-token", secret));
    }
    let body = json!({"organizationId": tenant_id});
    let response = proxy::forward(
        "POST",
        &format!("{base}/internal/impersonation/issue"),
        &headers,
        Some(body.to_string().into_bytes()),
        Duration::from_millis(10_000),
    )
    .await
    .map_err(|e| {
        ApiError(HttpError::new(
            503,
            format!("Central auth service unavailable: {e}"),
        ))
    })?;
    if response.status == 200 {
        return Ok(serde_json::from_slice(&response.body).unwrap_or(Value::Null));
    }
    if response.status >= 500 {
        return Err(ApiError(HttpError::new(
            503,
            format!("Central auth service error (HTTP {})", response.status),
        )));
    }
    let parsed: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
    let code = parsed.get("error").and_then(Value::as_str);
    let message = parsed
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| code.map(str::to_string))
        .unwrap_or_else(|| format!("Impersonation issue failed (HTTP {})", response.status));
    Err(ApiError(HttpError::new(response.status, message)))
}

/// Status-change mail seam: Node sends suspension/reactivation
/// mail best-effort (warn-only). No mail transport is ported in
/// this crate yet, so this logs the named seam instead of faking
/// a send; the DB transition itself is real.
pub fn status_mail_seam(kind: &str, slug: &str) {
    tracing::warn!(
        slug,
        kind,
        "status email not sent: platform mail transport seam not ported"
    );
}
