//! saas-api binary assembly (wave 3 lane A): platform router +
//! operator seam. Central Better Auth session is resolved through
//! the guard lane's client; the operator role comes from the
//! session's platformRole when present, else the `PlatformUser`
//! row (id == central user id invariant). Absent/invalid session =
//! no OperatorContext extension = platform handlers 401 fail-closed.
//! Internal routes keep their own service-token guard.
//!
//! Gaps (named): audit sink logs intent/completion — durable audit
//! table write is the platform lane's remaining slice; billing
//! `routes()` overlaps subscriptions module paths and is not merged
//! (pricing/add-ons routes missing until lanes reconcile).

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use ecomate_api::guard::{CentralAuthClient, CentralAuthConfig};
use ecomate_core::config::{Service, env_string};
use ecomate_core::observability::{CORRELATION_ID_HEADER, REQUEST_ID_HEADER, resolve_request_id};
use ecomate_db::{DbKind, DbPool, PoolConfig};
use ecomate_platform::{AuditSink, OperatorContext, PlatformState};
use serde_json::{Value, json};

fn header_str(request: &Request, name: &str) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// Operator-seam state.
#[derive(Clone)]
struct OperatorSeam {
    client: CentralAuthClient,
    db: Arc<DbPool>,
}

/// Resolve session -> OperatorContext extension (best-effort;
/// failure leaves the extension absent and handlers fail closed).
async fn operator_seam(
    State(seam): State<OperatorSeam>,
    mut request: Request,
    next: Next,
) -> Response {
    let cookie = header_str(&request, "cookie");
    let host = header_str(&request, "host");
    let correlation = header_str(&request, CORRELATION_ID_HEADER)
        .or_else(|| header_str(&request, REQUEST_ID_HEADER));
    // Outcome logging (no cookie/token/secret values): a silent
    // seam drop made console login bounce undiagnosable.
    let has_cookie = cookie.as_deref().is_some_and(|c| !c.is_empty());
    match seam
        .client
        .get_session(cookie.as_deref(), host.as_deref(), correlation.as_deref())
        .await
    {
        Ok(Some(session)) => {
            let role = match session.user.platform_role.clone() {
                Some(role) if !role.trim().is_empty() => Some(role),
                _ => {
                    lookup_platform_role(&seam.db, &session.user.id, &session.user.email).await
                }
            };
            match role {
                Some(role) => {
                    request.extensions_mut().insert(OperatorContext {
                        id: session.user.id.clone(),
                        role,
                        name: session.user.name.clone(),
                        email: session.user.email.clone(),
                        two_factor_enabled: session.user.two_factor_enabled.unwrap_or(false),
                    });
                }
                None => tracing::warn!(
                    host = host.as_deref().unwrap_or(""),
                    reason = "no_platform_role",
                    "saas.operator_seam_rejected"
                ),
            }
        }
        Ok(None) if has_cookie => tracing::warn!(
            host = host.as_deref().unwrap_or(""),
            reason = "session_none_with_cookie",
            "saas.operator_seam_rejected"
        ),
        Ok(None) => {}
        Err(_) => tracing::warn!(
            host = host.as_deref().unwrap_or(""),
            reason = "session_upstream_error",
            "saas.operator_seam_rejected"
        ),
    }
    next.run(request).await
}

async fn lookup_platform_role(db: &DbPool, user_id: &str, email: &str) -> Option<String> {
    // Central ids are 32-char alphanumeric, PlatformUser.id is
    // text — a UUID gate here silently drops every real operator.
    // Social sign-in can mint a session for a central user whose
    // id differs from the PlatformUser row (same email): fall
    // back to email match (2026-12-24 Google leg 401 proof).
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT role::text FROM "PlatformUser"
           WHERE id::text = $1::text OR lower(email) = lower($2)
           ORDER BY (id::text = $1::text) DESC LIMIT 1"#,
    )
    .bind(user_id)
    .bind(email)
    .fetch_optional(db.pool())
    .await
    .ok()?;
    row.map(|(role,)| role)
}

/// Correlation-id middleware: platform echoes both headers
/// (observability doc: request-id.middleware.ts).
async fn correlation_id(mut request: Request, next: Next) -> Response {
    let id = resolve_request_id(
        header_str(&request, CORRELATION_ID_HEADER).as_deref(),
        header_str(&request, REQUEST_ID_HEADER).as_deref(),
    );
    if let Ok(value) = HeaderValue::from_str(&id) {
        request
            .headers_mut()
            .insert(CORRELATION_ID_HEADER, value.clone());
        request.headers_mut().insert(REQUEST_ID_HEADER, value);
    }
    let mut response = next.run(request).await;
    if let Ok(value) = HeaderValue::from_str(&id) {
        response
            .headers_mut()
            .insert(CORRELATION_ID_HEADER, value.clone());
        response.headers_mut().insert(REQUEST_ID_HEADER, value);
    }
    response
}

/// Request outcome log (method + path + status only; never
/// query/cookie/body): console overview crash 2026-12-24 was
/// undiagnosable because no log named the failing endpoint.
async fn request_log(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    let response = next.run(request).await;
    let status = response.status().as_u16();
    if status >= 400 {
        tracing::warn!(%method, path = %path, status, "saas.request");
    } else {
        tracing::info!(%method, path = %path, status, "saas.request");
    }
    response
}

async fn health() -> Json<Value> {
    Json(json!({"status": "ok", "service": "saas-api", "runtime": "rust"}))
}

async fn ready(State(db): State<Arc<DbPool>>) -> Response {
    let db_ok = tokio::time::timeout(Duration::from_secs(2), db.ping())
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(json!({
            "status": if db_ok { "ok" } else { "error" },
            "service": "saas-api",
            "runtime": "rust",
            "checks": {"database": if db_ok { "ok" } else { "down" }},
        })),
    )
        .into_response()
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!(service = "saas-api", "shutdown signal received, draining");
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--healthcheck") {
        use std::io::{Read, Write};
        let port = std::env::var("PLATFORM_PORT").unwrap_or_else(|_| "4100".into());
        let mut stream =
            std::net::TcpStream::connect(("127.0.0.1", port.parse::<u16>().unwrap_or(4100)))?;
        stream.write_all(b"GET /api/health HTTP/1.0\r\n\r\n")?;
        let mut buf = String::new();
        stream.read_to_string(&mut buf)?;
        if buf.contains("200") || buf.contains("503") {
            // Node healthcheck passes degraded 503 too
            return Ok(());
        }
        anyhow::bail!("healthcheck failed: {buf}");
    }

    ecomate_core::observability::init_tracing(Service::SaasApi.name());

    let pool_config = PoolConfig::from_env(DbKind::Platform)?;
    PoolConfig::check_budget(std::slice::from_ref(&pool_config))?;
    let db = Arc::new(DbPool::connect_lazy(pool_config)?);

    // Audit sink: structured log intent/completion. Durable audit
    // rows are the platform lane's remaining slice — without a sink
    // every platform tx would fail closed, so assembly provides one
    // and names the gap.
    let audit: AuditSink = Arc::new(|phase| {
        Box::pin(async move {
            tracing::info!(?phase, "platform audit");
            Ok(())
        })
    });

    let state = PlatformState {
        db: Arc::clone(&db),
        audit: Some(audit),
        internal_token: env_string("INTERNAL_SERVICE_SECRET", "").into(),
    };
    let seam = OperatorSeam {
        client: CentralAuthClient::new(CentralAuthConfig::from_env()),
        db: Arc::clone(&db),
    };

    let platform = ecomate_platform::router(state)
        .layer(axum::middleware::from_fn_with_state(
            ecomate_core::perf::PerfLimits::new(256).map_err(anyhow::Error::msg)?,
            ecomate_core::perf::perf_layer,
        ))
        .layer(axum::middleware::from_fn_with_state(seam, operator_seam))
        .layer(axum::middleware::from_fn(request_log))
        .layer(axum::middleware::from_fn(correlation_id));
    // /api/health is owned by ecomate-platform ops module (wave 5
    // lane C); bin keeps only live/ready probes.
    let app: Router = Router::new()
        .route("/api/health/live", get(health))
        .merge(
            Router::new()
                .route("/api/health/ready", get(ready))
                .with_state(Arc::clone(&db)),
        )
        .merge(platform);

    let addr = Service::SaasApi.bind_addr()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, service = "saas-api", "listening");
    ecomate_core::perf::serve_with_drain_ceiling(
        listener,
        app,
        shutdown_signal(),
        ecomate_core::perf::DRAIN_CEILING,
    )
    .await?;
    Ok(())
}
