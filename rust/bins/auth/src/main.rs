//! auth binary: thin main (PLAN section 2). Fail-closed boot on
//! missing BETTER_AUTH_SECRET / INTERNAL_SERVICE_SECRET / AUTH_DB_URL.
//! Port AUTH_PORT default 4200, health `/health` (Node inventory).
//! Mail/SMS wire to the platform internal relays by default
//! (PLATFORM_API_URL/AUTH_PLATFORM_API_URL + INTERNAL_SERVICE_SECRET,
//! in AuthState::new); log-only only on explicit
//! AUTH_MAIL_MODE/AUTH_SMS_MODE=log opt-in.

use ecomate_auth::config::AuthConfig;
use ecomate_auth::http;
use ecomate_auth::service::AuthState;
use ecomate_db::{DbKind, DbPool, PoolConfig};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Docker HEALTHCHECK entry (distroless has no shell/curl).
    if std::env::args().nth(1).as_deref() == Some("--healthcheck") {
        use std::io::{Read, Write};
        let port = std::env::var("AUTH_PORT").unwrap_or_else(|_| "4200".into());
        let mut stream =
            std::net::TcpStream::connect(("127.0.0.1", port.parse::<u16>().unwrap_or(4200)))?;
        stream.write_all(b"GET /health HTTP/1.0\r\n\r\n")?;
        let mut buf = String::new();
        stream.read_to_string(&mut buf)?;
        if buf.contains("200") {
            return Ok(());
        }
        anyhow::bail!("healthcheck failed: {buf}");
    }
    ecomate_core::observability::init_tracing("auth");

    let config = AuthConfig::from_env().map_err(anyhow::Error::msg)?;
    tracing::info!(
        mail_mode = if config.mail_log_only {
            "log"
        } else {
            "platform-relay"
        },
        sms_mode = if config.sms_log_only {
            "log"
        } else {
            "platform-relay"
        },
        platform_relay_configured = !config.platform_api_url.is_empty(),
        "auth mail/SMS transport wired"
    );
    let pool_config = PoolConfig::from_env(DbKind::Auth)?;
    let db = DbPool::connect_lazy(pool_config)?;
    let state = AuthState::new(db.pool().clone(), config);
    // Boot schema self-check: a wrong AUTH_DB_URL (tenant/platform
    // DB) must be one loud log line naming the database reached,
    // not scattered relation-"user" request errors (2026-12-24).
    {
        let pool = db.pool().clone();
        let schema_state = state.clone();
        tokio::spawn(async move {
            for attempt in 1..=5 {
                match ecomate_auth::repo::verify_auth_schema(&pool).await {
                    Ok((database, missing)) if missing.is_empty() => {
                        schema_state.set_schema_ok(true);
                        tracing::info!(database, "auth schema verified");
                        return;
                    }
                    Ok((database, missing)) => {
                        schema_state.set_schema_ok(false);
                        tracing::error!(
                            database,
                            ?missing,
                            "auth schema mismatch: AUTH_DB_URL does not point at ecomate_auth"
                        );
                        return;
                    }
                    Err(e) => {
                        tracing::warn!(attempt, error = %e, "auth schema check failed");
                    }
                }
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
        });
    }
    // Platform-stored OAuth credentials (Node oauth-settings
    // loader + refresher): boot retry, then periodic merge over
    // env. Without this, empty AUTH_GOOGLE_ID/SECRET env leaves
    // Google disabled even when console settings hold creds.
    tokio::spawn(ecomate_auth::oauth_settings::load_and_refresh(
        state.config.clone(),
        state.social.clone(),
    ));
    // Platform MFA policy cache (same refresher precedent):
    // disable/enable context resolution reads this cell.
    tokio::spawn(ecomate_auth::mfa::load_and_refresh(
        state.config.clone(),
        state.mfa_platform.clone(),
    ));
    let app = http::router(state)
        .layer(axum::middleware::from_fn_with_state(
            ecomate_core::perf::PerfLimits::new(256).map_err(anyhow::Error::msg)?,
            ecomate_core::perf::perf_layer,
        ))
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::catch_panic,
        ))
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::request_log,
        ))
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::correlation_id,
        ));

    let addr = ecomate_core::config::bind_addr("AUTH_PORT", 4200)?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, service = "auth", "listening");
    ecomate_core::perf::serve_with_drain_ceiling(
        listener,
        app,
        shutdown_signal(),
        ecomate_core::perf::DRAIN_CEILING,
    )
    .await?;
    Ok(())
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
    tracing::info!(service = "auth", "shutdown signal received, draining");
}
