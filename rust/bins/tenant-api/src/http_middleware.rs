//! HTTP middleware assembly for tenant-api, Node guard order
//! (TENANT-RESOLUTION.md §4): TenantMiddleware -> CorrelationId ->
//! TenantGuard -> CentralSessionAuthGuard -> Roles -> Feature ->
//! Permissions. Subscription/limit guards consume RouteMeta billing
//! fields and land with the route-metadata table (next lane); the
//! interim meta selector below is fail-closed for admin surfaces.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use ecomate_api::guard::{GuardState, RouteMeta, guard};
use ecomate_api::tenant_middleware::{TenantContext, forbidden_response};
use ecomate_core::observability::{CORRELATION_ID_HEADER, REQUEST_ID_HEADER, resolve_request_id};

/// Correlation-id middleware (Node parity): inbound
/// `x-correlation-id` then `x-request-id`, validated, else UUID;
/// echoed as `x-correlation-id` and forwarded on the request so the
/// guard's outbound auth call propagates it.
pub async fn correlation_id(mut request: Request, next: Next) -> Response {
    let header = |req: &Request, name: &str| {
        req.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    let id = resolve_request_id(
        header(&request, CORRELATION_ID_HEADER).as_deref(),
        header(&request, REQUEST_ID_HEADER).as_deref(),
    );
    if let Ok(value) = HeaderValue::from_str(&id) {
        request.headers_mut().insert(CORRELATION_ID_HEADER, value);
    }
    let mut response = next.run(request).await;
    if let Ok(value) = HeaderValue::from_str(&id) {
        response.headers_mut().insert(CORRELATION_ID_HEADER, value);
    }
    response
}

/// Bridge: tenant middleware inserts `TenantContext`; orders/inbox
/// handlers extract `Arc<TenantContext>`. Insert the Arc twin so both
/// extractor shapes resolve (crate-level unification is a later lane).
pub async fn tenant_context_arc(mut request: Request, next: Next) -> Response {
    if let Some(ctx) = request.extensions().get::<TenantContext>().cloned() {
        request.extensions_mut().insert(Arc::new(ctx));
    }
    next.run(request).await
}

/// TenantGuard equivalent: every assembled module route is
/// tenant-scoped in Node (health is mounted outside this layer).
/// No resolved tenant -> 403 TENANT_CONTEXT_REQUIRED, never a
/// handler-level 500 from a missing extension.
pub async fn require_tenant(request: Request, next: Next) -> Response {
    if request.extensions().get::<TenantContext>().is_none() {
        return forbidden_response("TENANT_CONTEXT_REQUIRED", "Tenant context is required");
    }
    next.run(request).await
}

/// Interim route-meta selection until the per-route metadata table
/// lands (guard lane seam). Public = storefront/guest/webhook
/// surfaces Node marks @Public; everything else requires an
/// authenticated session (own-scoped floor). Roles/features/
/// permissions per route are NOT yet enforced by this selector —
/// that is the named next-lane gap, not silent parity.
fn meta_for(method: &Method, path: &str) -> RouteMeta {
    let public = match (method, path) {
        (m, p) if *m == Method::GET && is_public_read(p) => true,
        (m, "/api/orders") if *m == Method::POST => true, // guest checkout
        (_, p) if p.starts_with("/api/webhooks") => true, // own signature auth
        (_, p) if p.starts_with("/api/store-bridge") => true,
        _ => false,
    };
    if public {
        RouteMeta::public()
    } else {
        RouteMeta::own_scoped()
    }
}

fn is_public_read(path: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "/api/products",
        "/api/categories",
        "/api/brands",
        "/api/tags",
        "/api/attributes",
        "/api/size-charts",
        "/api/combos",
        "/api/coupons/validate",
        "/api/health",
    ];
    PREFIXES.iter().any(|p| path.starts_with(p))
}

/// Guard middleware with interim meta selection; session resolution
/// and actor-extension insertion live in `ecomate_api::guard`.
pub async fn guard_layer(
    State(state): State<GuardState>,
    request: Request,
    next: Next,
) -> Response {
    let meta = meta_for(request.method(), request.uri().path());
    guard(State((state, meta)), request, next).await
}

/// 404 fallback in the Node error shape.
pub async fn not_found(request: Request) -> Response {
    let path = request.uri().path().to_string();
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    (
        StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({
            "statusCode": 404,
            "message": format!("Cannot {} {}", request.method(), path),
            "error": "Not Found",
            "timestamp": ts,
            "path": path,
        })),
    )
        .into_response()
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn meta_selector_public_vs_authenticated() {
        assert!(meta_for(&Method::GET, "/api/products").public);
        assert!(meta_for(&Method::POST, "/api/orders").public);
        assert!(meta_for(&Method::POST, "/api/webhooks/meta").public);
        assert!(!meta_for(&Method::GET, "/api/orders").public);
        assert!(!meta_for(&Method::GET, "/api/inbox/overview").public);
        assert!(!meta_for(&Method::POST, "/api/products").public);
        assert!(meta_for(&Method::GET, "/api/inbox/overview").own_scoped);
    }
}
