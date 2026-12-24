//! Production performance defaults (Boss 2026-12-22, PLAN §17):
//! per-request deadline, explicit body limits, bounded concurrency
//! with load-shed, graceful-shutdown drain ceiling. Applied by bins
//! OUTSIDE module routers but never over health/realtime (WS is
//! long-lived by contract). Error bodies keep the Node shape
//! `{statusCode,message,error,timestamp,path}` (error.rs).
//!
//! Defaults: timeout 15s (upload/import/export 120s), body 1MiB
//! (Fastify Node default; auth 64KiB, upload 16MiB covering Node's
//! 15MB media cap, import 2MiB), concurrency per-service. Env
//! overrides PERF_REQUEST_TIMEOUT_MS / PERF_MAX_CONCURRENCY /
//! PERF_BODY_LIMIT_BYTES, fail-closed on garbage.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use tokio::sync::Semaphore;

use crate::error::HttpError;

pub const KIB: usize = 1024;
pub const MIB: usize = 1024 * KIB;

#[derive(Clone)]
pub struct PerfLimits {
    pub timeout: Duration,
    pub long_timeout: Duration,
    pub body_limit: usize,
    pub auth_body_limit: usize,
    pub upload_body_limit: usize,
    semaphore: Arc<Semaphore>,
}

impl PerfLimits {
    pub fn new(max_concurrency: usize) -> Result<Self, String> {
        let timeout_ms = env_u64("PERF_REQUEST_TIMEOUT_MS", 15_000)?;
        let concurrency = env_u64("PERF_MAX_CONCURRENCY", max_concurrency as u64)?;
        let body = env_u64("PERF_BODY_LIMIT_BYTES", MIB as u64)?;
        if timeout_ms == 0 || concurrency == 0 || body == 0 {
            return Err("PERF_* limits must be > 0".into());
        }
        Ok(Self {
            timeout: Duration::from_millis(timeout_ms),
            long_timeout: Duration::from_millis(timeout_ms.saturating_mul(8)),
            body_limit: body as usize,
            auth_body_limit: 64 * KIB,
            upload_body_limit: 16 * MIB,
            semaphore: Arc::new(Semaphore::new(concurrency as usize)),
        })
    }

    fn classify(&self, path: &str) -> (Duration, usize) {
        if path.contains("/upload") || path.contains("/media") && path.contains("import") {
            (self.long_timeout, self.upload_body_limit)
        } else if path.contains("/import") || path.contains("/export") {
            (self.long_timeout, 2 * MIB)
        } else if path.contains("/auth") || path.contains("better-auth") || path.contains("/login")
        {
            (self.timeout, self.auth_body_limit.min(self.body_limit))
        } else {
            (self.timeout, self.body_limit)
        }
    }
}

fn env_u64(name: &str, default: u64) -> Result<u64, String> {
    match std::env::var(name) {
        Err(_) => Ok(default),
        Ok(v) => v.trim().parse::<u64>().map_err(|e| {
            tracing::warn!(env = name, value = %v, error = %e, "perf env parse failed");
            format!("{name} must be a positive integer")
        }),
    }
}

fn node_error(status: u16, message: &str, path: &str) -> Response {
    HttpError::new(status, message).into_response_with_path(path)
}

/// Middleware: load-shed 503+Retry-After when saturated, 413 over
/// body limit (Content-Length fast path + DefaultBodyLimit extension
/// for chunked/extractor reads), 408 past the deadline.
pub async fn perf_layer(
    State(limits): State<PerfLimits>,
    mut req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let (deadline, body_limit) = limits.classify(&path);
    if let Some(len) = req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok())
        && len > body_limit
    {
        tracing::warn!(path = %path, len, body_limit, "perf.body_too_large");
        return node_error(413, "Payload Too Large", &path);
    }
    req.extensions_mut()
        .insert(DefaultBodyLimit::max(body_limit));
    let Ok(_permit) = limits.semaphore.clone().try_acquire_owned() else {
        tracing::warn!(path = %path, "perf.load_shed");
        let mut resp = node_error(503, "Service Unavailable", &path);
        resp.headers_mut()
            .insert(header::RETRY_AFTER, header::HeaderValue::from_static("1"));
        return resp;
    };
    match tokio::time::timeout(deadline, next.run(req)).await {
        Ok(resp) => resp,
        Err(_) => {
            tracing::warn!(path = %path, deadline_ms = deadline.as_millis() as u64, "perf.request_timeout");
            node_error(408, "Request Timeout", &path)
        }
    }
}

/// Drain ceiling: after the shutdown signal, in-flight requests get
/// at most `ceiling` before the process exits (deploy never hangs
/// on a stuck WS/SSE/connection). Readiness is the caller's job.
pub async fn serve_with_drain_ceiling(
    listener: tokio::net::TcpListener,
    app: axum::Router,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
    ceiling: Duration,
) -> std::io::Result<()> {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let signal = async move {
        shutdown.await;
        let _ = tx.send(());
    };
    let serve = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(signal);
    let serve = async move { serve.await };
    tokio::pin!(serve);
    tokio::select! {
        r = &mut serve => r,
        _ = async {
            let _ = rx.await;
            tokio::time::sleep(ceiling).await;
        } => {
            tracing::warn!(?ceiling, "drain ceiling hit, exiting");
            Ok(())
        }
    }
}

pub const DRAIN_CEILING: Duration = Duration::from_secs(15);

impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        self.into_response_with_path("")
    }
}

impl HttpError {
    pub fn into_response_with_path(self, path: &str) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default();
        let body = self.body(path, &ts);
        (status, axum::Json(body)).into_response()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::routing::{get, post};
    use tower::ServiceExt;

    fn app(limits: PerfLimits) -> Router {
        Router::new()
            .route("/api/ping", get(|| async { "ok" }))
            .route(
                "/api/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    "late"
                }),
            )
            .route("/api/echo", post(|b: String| async move { b }))
            .layer(axum::middleware::from_fn_with_state(limits, perf_layer))
    }

    fn limits() -> PerfLimits {
        let mut l = PerfLimits::new(1).unwrap();
        l.timeout = Duration::from_millis(50);
        l.body_limit = 16;
        l
    }

    #[tokio::test]
    async fn timeout_408_node_shape() {
        let resp = app(limits())
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/slow")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::REQUEST_TIMEOUT);
        let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["statusCode"], 408);
        assert_eq!(v["path"], "/api/slow");
        assert!(v["timestamp"].is_string());
    }

    #[tokio::test]
    async fn body_limit_413() {
        let resp = app(limits())
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/echo")
                    .header(header::CONTENT_LENGTH, "100")
                    .body(axum::body::Body::from("x".repeat(100)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn load_shed_503_retry_after() {
        let l = limits();
        let _held = l.semaphore.clone().try_acquire_owned().unwrap();
        let resp = app(l)
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/ping")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[header::RETRY_AFTER], "1");
    }

    #[test]
    fn classify_upload_and_auth() {
        let l = PerfLimits::new(4).unwrap();
        assert_eq!(l.classify("/api/media/upload").1, 16 * MIB);
        assert_eq!(l.classify("/api/better-auth/sign-in/email").1, 64 * KIB);
        assert_eq!(l.classify("/api/products").1, MIB);
    }
}
