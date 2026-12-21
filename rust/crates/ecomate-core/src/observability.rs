//! Request-id + structured JSON tracing (PLAN section 9).
//!
//! Parity evidence (main `69d487c`, read 2026-12-22):
//! - `apps/backend/src/common/middleware/correlation-id.middleware.ts`:
//!   inbound id from `x-correlation-id` then `x-request-id`, valid iff
//!   `^[A-Za-z0-9._-]{1,128}$`, else fresh UUID; echoed as
//!   `x-correlation-id` response header; propagated outbound as
//!   `x-correlation-id`.
//! - `apps/platform-api/src/observability/request-id.middleware.ts`: same
//!   id echoed as both `x-request-id` and `x-correlation-id`.
//! - `apps/backend/src/observability/logging.config.ts`: pino JSON lines
//!   carrying `service`, `tenantId`, `requestId` (omitted when absent,
//!   never null); secret headers/fields redacted (list below).
//! - Log level env is `LOG_LEVEL` (both APIs).

use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};

pub const CORRELATION_ID_HEADER: &str = "x-correlation-id";
pub const REQUEST_ID_HEADER: &str = "x-request-id";

/// Header names whose values must never reach a log line (Node list,
/// logging.config.ts). API crates must redact these before logging headers.
pub const SECRET_LOG_HEADERS: &[&str] = &[
    "x-platform-service-token",
    "x-internal-secret",
    "x-api-key",
    "authorization",
    "cookie",
    "set-cookie",
    "x-revalidation-secret",
    "x-edge-token",
    "x-pos-session-id",
    "x-hub-signature-256",
    "x-shopify-hmac-sha256",
    "x-wc-webhook-signature",
    "x-signature",
    "x-redx-signature",
    "x-pathao-signature",
    "x-carrybee-webhook-signature",
    "x-ecomate-signature",
];

/// Bounded, header/log-safe correlation ids only (Node regex parity).
pub fn is_valid_correlation_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Inbound id: `x-correlation-id` first, then `x-request-id` (tenant-api
/// order); invalid/absent -> fresh UUID. Pass header values as looked up
/// case-insensitively by the HTTP layer.
pub fn resolve_request_id(correlation: Option<&str>, request: Option<&str>) -> String {
    if let Some(v) = correlation.filter(|v| is_valid_correlation_id(v)) {
        return v.to_string();
    }
    if let Some(v) = request.filter(|v| is_valid_correlation_id(v)) {
        return v.to_string();
    }
    uuid::Uuid::new_v4().to_string()
}

/// Init JSON tracing once per binary. Level from `LOG_LEVEL`
/// (Node parity; pino levels trace/debug/info/warn/error/fatal map onto
/// tracing levels), default info. Returns false if already initialised
/// (never panics on double-init).
pub fn init_tracing(service: &str) -> bool {
    let level = std::env::var("LOG_LEVEL").unwrap_or_else(|_| "info".to_string());
    let filter = EnvFilter::try_new(map_level(&level)).unwrap_or_else(|_| EnvFilter::new("info"));
    let layer = fmt::layer()
        .json()
        .flatten_event(true)
        .with_current_span(true)
        .with_span_list(false);
    let ok = tracing_subscriber::registry()
        .with(filter)
        .with(layer)
        .try_init()
        .is_ok();
    if ok {
        tracing::info!(service, "tracing initialised");
    }
    ok
}

fn map_level(raw: &str) -> &str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "fatal" | "error" => "error",
        "warn" => "warn",
        "debug" => "debug",
        "trace" => "trace",
        _ => "info",
    }
}

/// Request span carrying the Node log fields. Attach `tenant_id` when
/// known; absent fields are omitted from JSON, never null (Node mixin).
#[macro_export]
macro_rules! request_span {
    ($request_id:expr) => {
        tracing::info_span!("request", requestId = %$request_id)
    };
    ($request_id:expr, $tenant_id:expr) => {
        tracing::info_span!("request", requestId = %$request_id, tenantId = %$tenant_id)
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn correlation_id_validation_matches_node_regex() {
        assert!(is_valid_correlation_id("abc-123_X.y"));
        assert!(!is_valid_correlation_id(""));
        assert!(!is_valid_correlation_id("has space"));
        assert!(!is_valid_correlation_id("slash/no"));
        assert!(!is_valid_correlation_id(&"a".repeat(129)));
        assert!(is_valid_correlation_id(&"a".repeat(128)));
    }

    #[test]
    fn resolve_prefers_correlation_then_request_then_uuid() {
        assert_eq!(resolve_request_id(Some("c1"), Some("r1")), "c1");
        assert_eq!(resolve_request_id(Some("bad id"), Some("r1")), "r1");
        assert_eq!(resolve_request_id(None, Some("r1")), "r1");
        let generated = resolve_request_id(None, None);
        assert!(uuid::Uuid::parse_str(&generated).is_ok());
    }

    #[test]
    fn level_mapping() {
        assert_eq!(map_level("fatal"), "error");
        assert_eq!(map_level("WARN"), "warn");
        assert_eq!(map_level("nonsense"), "info");
    }
}
