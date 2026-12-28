//! saas-api binary assembly (wave 3 lane A): platform router +
//! operator seam. Central Better Auth session is resolved through
//! the guard lane's client; the operator role comes from the
//! session's platformRole when present, else the `PlatformUser`
//! row (id == central user id invariant). Absent/invalid session =
//! no OperatorContext extension = platform handlers 401 fail-closed.
//! Internal routes keep their own service-token guard.
//!
//! Audit sink writes durable AuditLog rows for operator writes
//! (cycle-11). Gaps (named): billing
//! `routes()` overlaps subscriptions module paths and is not merged
//! (pricing/add-ons routes missing until lanes reconcile).

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use ecomate_api::guard::{CentralAuthClient, CentralAuthConfig};
use ecomate_core::config::{Service, env_string};
use ecomate_core::observability::{
    CORRELATION_ID_HEADER, REQUEST_ID_HEADER, catch_panic, correlation_id, request_log,
};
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
    platform: PlatformState,
    /// MFA policy cache (30 s) for the required gate.
    mfa_cache: Arc<
        std::sync::Mutex<
            Option<(
                ecomate_core::mfa_policy::PlatformMfaPolicy,
                std::time::Instant,
            )>,
        >,
    >,
}

impl OperatorSeam {
    async fn mfa_policy(&self) -> ecomate_core::mfa_policy::PlatformMfaPolicy {
        if let Ok(guard) = self.mfa_cache.lock()
            && let Some((policy, at)) = guard.as_ref()
            && at.elapsed() < Duration::from_secs(30)
        {
            return policy.clone();
        }
        match ecomate_platform::load_mfa_policy(&self.platform).await {
            Ok(policy) => {
                if let Ok(mut guard) = self.mfa_cache.lock() {
                    *guard = Some((policy.clone(), std::time::Instant::now()));
                }
                policy
            }
            Err(e) => {
                tracing::warn!(error = %e.0.message, "saas.mfa_policy.load_failed");
                self.mfa_cache
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|(p, _)| p.clone()))
                    .unwrap_or_default()
            }
        }
    }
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
                Some(role) if !role.trim().is_empty() => Ok(Some(role)),
                _ => lookup_platform_role(&seam.db, &session.user.id, &session.user.email).await,
            };
            let role = match role {
                Ok(role) => role,
                Err(resp) => return resp,
            };
            match role {
                Some(role) => {
                    let impersonated = session.session.impersonated_by.is_some();
                    let enrolled = session.user.two_factor_enabled.unwrap_or(false);
                    // MFA required-not-enrolled gate (after
                    // grace): only me/logout/policy/health pass;
                    // enrolment lives on the auth service.
                    // Impersonated sessions are exempt.
                    if !enrolled
                        && !impersonated
                        && !ecomate_platform::mfa_gate_allows(
                            request.method().as_str(),
                            request.uri().path(),
                        )
                        && !request.uri().path().starts_with("/api/internal/")
                    {
                        let policy = seam.mfa_policy().await;
                        let env_required = ecomate_core::mfa_policy::superadmin_env_required(
                            std::env::var("AUTH_SUPERADMIN_MFA_REQUIRED")
                                .ok()
                                .as_deref(),
                        );
                        let effective = ecomate_core::mfa_policy::effective_platform_policy(
                            &policy,
                            &role,
                            env_required,
                        );
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);
                        if ecomate_core::mfa_policy::gate_blocks(
                            effective,
                            enrolled,
                            policy.updated_at,
                            policy.grace_days,
                            now,
                            impersonated,
                        ) {
                            return (
                                StatusCode::FORBIDDEN,
                                Json(json!({
                                    "statusCode": 403,
                                    "code": "MFA_SETUP_REQUIRED",
                                    "message": "Two-factor authentication setup is required for your role. Please enable it to continue.",
                                })),
                            )
                                .into_response();
                        }
                    }
                    request.extensions_mut().insert(OperatorContext {
                        id: session.user.id.clone(),
                        role,
                        name: session.user.name.clone(),
                        email: session.user.email.clone(),
                        two_factor_enabled: enrolled,
                        impersonated,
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
        Err(e) => {
            // Upstream auth failure is NOT "no session": returning
            // 401 here destroys the console session on a transient
            // auth outage. 503 coded, session untouched.
            tracing::error!(
                host = host.as_deref().unwrap_or(""),
                reason = "session_upstream_error",
                status = e.status, error = %e.message,
                "saas.operator_seam_upstream_error"
            );
            return seam_unavailable(
                "AUTH_UPSTREAM_UNAVAILABLE",
                "Central auth service unavailable",
            );
        }
    }
    next.run(request).await
}

fn seam_unavailable(code: &'static str, message: &'static str) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({ "statusCode": 503, "code": code, "message": message })),
    )
        .into_response()
}

async fn lookup_platform_role(
    db: &DbPool,
    user_id: &str,
    email: &str,
) -> Result<Option<String>, Response> {
    // Central ids are 32-char alphanumeric, PlatformUser.id is
    // text — a UUID gate here silently drops every real operator.
    // Social sign-in can mint a session for a central user whose
    // id differs from the PlatformUser row (same email): fall
    // back to email match (2026-12-24 Google leg 401 proof).
    let email = email.trim();
    let row: Option<(String, bool, bool)> = sqlx::query_as(
        r#"SELECT role::text,
                  (id::text = $1::text) AS id_match,
                  (lower(btrim(email)) = lower($2)) AS email_match
           FROM "PlatformUser"
           WHERE id::text = $1::text OR lower(btrim(email)) = lower($2)
           ORDER BY (id::text = $1::text) DESC LIMIT 1"#,
    )
    .bind(user_id)
    .bind(email)
    .fetch_optional(db.pool())
    .await
    .map_err(|e| {
        // DB error != no_platform_role: 503 distinct code so a
        // platform DB outage never masquerades as a role denial.
        tracing::error!(error = %e, "saas.platform_role_lookup_failed");
        seam_unavailable("PLATFORM_DB_UNAVAILABLE", "Platform database unavailable")
    })?;
    // Outcome only (domain, never full email/id): distinguishes
    // id-match vs email-match vs no row on the next live attempt.
    let domain = email.rsplit('@').next().unwrap_or("");
    match &row {
        Some((role, id_match, email_match)) => tracing::info!(
            match_kind = if *id_match { "id_match" } else { "email_match" },
            id_match,
            email_match,
            role_present = !role.trim().is_empty(),
            email_domain = domain,
            email_present = !email.is_empty(),
            "saas.platform_role_lookup"
        ),
        None => tracing::warn!(
            match_kind = "none",
            email_domain = domain,
            email_present = !email.is_empty(),
            user_id_present = !user_id.is_empty(),
            "saas.platform_role_lookup"
        ),
    }
    Ok(row
        .map(|(role, _, _)| role)
        .filter(|r| !r.trim().is_empty()))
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

    // Migration boot gate (db-migrate Rust port): embedded platform
    // migrations auto-apply on staging; production applies only
    // with ECOMATE_MIGRATE_PROD_APPROVED=1 (Boss review), else
    // pending migrations fail boot closed. Swarm ignores compose
    // depends_on, so this in-process gate — not service ordering —
    // is the fail-closed guarantee. Advisory lock serialises
    // replicas; already-applied is a cheap no-op.
    ecomate_migrate::boot_gate("platform-api").await?;

    let pool_config = PoolConfig::from_env(DbKind::Platform)?;
    PoolConfig::check_budget(std::slice::from_ref(&pool_config))?;
    let db = Arc::new(DbPool::connect_lazy(pool_config)?);

    // Audit sink: durable AuditLog rows for successful operator
    // writes (billing mutations, job runs, …). The previous
    // log-only sink left the console Audit page stale for days
    // while billing mutated (cycle-11 root).
    let audit: AuditSink = ecomate_platform::durable_audit_sink(Arc::clone(&db));

    let state = PlatformState {
        db: Arc::clone(&db),
        audit: Some(audit),
        internal_token: env_string("INTERNAL_SERVICE_SECRET", "").into(),
    };
    let seam = OperatorSeam {
        client: CentralAuthClient::new(CentralAuthConfig::from_env()),
        db: Arc::clone(&db),
        platform: state.clone(),
        mfa_cache: Arc::new(std::sync::Mutex::new(None)),
    };
    // Node UsageService.onModuleInit scheduled sweep.
    ecomate_platform::spawn_usage_refresh(state.clone());

    let platform = ecomate_platform::router(state)
        .layer(axum::middleware::from_fn_with_state(
            ecomate_core::perf::PerfLimits::new(256).map_err(anyhow::Error::msg)?,
            ecomate_core::perf::perf_layer,
        ))
        .layer(axum::middleware::from_fn_with_state(seam, operator_seam))
        .layer(axum::middleware::from_fn(catch_panic))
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
        .merge(platform)
        .layer(axum::middleware::from_fn(catch_panic));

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
