//! No local SQL: Node TenantSubscriptionService proxies every
//! route to the platform API with x-platform-service-token
//! (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET). The platform
//! client leg is not wired into this crate yet; handlers return
//! an honest 501 naming the exact platform endpoint.

/// Named platform leg for the 501 body.
pub(super) fn platform_leg(method: &str, path: &str) -> String {
    format!("platform subscription proxy leg not implemented: {method} {path}")
}
