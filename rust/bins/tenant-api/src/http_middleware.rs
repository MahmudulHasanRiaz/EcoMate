//! HTTP middleware assembly for tenant-api, Node guard order
//! (TENANT-RESOLUTION.md §4): TenantMiddleware -> CorrelationId ->
//! TenantGuard -> TenantSubscriptionGuard -> TenantLimitGuard ->
//! CentralSessionAuthGuard -> Roles -> Feature -> Permissions.
//! Per-route metadata comes from the generated decorator table
//! (`ecomate_api::guard::lookup_route_meta`, wave 4 lane A).

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use ecomate_api::guard::{GuardState, RouteMeta, guard, lookup_route_meta};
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

/// TenantGuard equivalent: no resolved tenant -> 403
/// TENANT_CONTEXT_REQUIRED, never a handler-level 500 from a
/// missing extension. `@SkipTenant()` routes (webhooks, install
/// landing, internal calls) run tenant-less, Node parity; health
/// is mounted outside this layer.
pub async fn require_tenant(request: Request, next: Next) -> Response {
    let skip = lookup_route_meta(request.method().as_str(), request.uri().path())
        .is_some_and(|entry| entry.meta.skip_tenant);
    if !skip && request.extensions().get::<TenantContext>().is_none() {
        return forbidden_response("TENANT_CONTEXT_REQUIRED", "Tenant context is required");
    }
    next.run(request).await
}

/// Per-route decorator metadata from the generated table
/// (tools/gen_route_meta.py). Unknown route = own-scoped floor
/// (authenticated, never public) so an unassembled path fails
/// closed before the 404 fallback.
fn meta_for(method: &Method, path: &str) -> RouteMeta {
    lookup_route_meta(method.as_str(), path)
        .map(|entry| entry.meta)
        .unwrap_or_else(RouteMeta::own_scoped)
}

/// Guard middleware with table-driven meta; session resolution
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
    fn meta_selector_from_generated_table() {
        assert!(meta_for(&Method::GET, "/api/products").public);
        assert!(meta_for(&Method::POST, "/api/orders").public);
        assert!(!meta_for(&Method::GET, "/api/orders").public);
        assert!(!meta_for(&Method::GET, "/api/inbox/overview").public);
        assert!(!meta_for(&Method::POST, "/api/products").public);
        // Roles/features now enforced from the table, not a floor.
        let create = meta_for(&Method::POST, "/api/products");
        assert_eq!(create.roles, &["superadmin", "admin", "employee"]);
        assert_eq!(create.requires_limit, Some(("products", 1)));
        // Unknown route fails closed (authenticated floor).
        let unknown = meta_for(&Method::GET, "/api/not-a-route");
        assert!(!unknown.public && unknown.own_scoped);
    }
}
