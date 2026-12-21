//! worker binary skeleton (wave 3 lane A): config fail-closed,
//! tenant DB pool, Redis reachability, queue registry inventory,
//! health surface, graceful drain. BullMQ consumption itself is
//! the worker-runtime lane (WORKER-QUEUES.md: wire compatibility
//! via bullmq-official spike) — this skeleton never fake-consumes:
//! it logs the exact queues it WILL claim and stays health-only
//! until that lane lands.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use ecomate_cache::Cache;
use ecomate_core::config::{Service, env_string};
use ecomate_db::{DbKind, DbPool, PoolConfig};
use ecomate_worker::queues::{DrainPolicy, REGISTRY};
use serde_json::{Value, json};

#[derive(Clone)]
struct HealthState {
    db: Arc<DbPool>,
    cache: Option<Cache>,
}

async fn health() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "worker",
        "runtime": "rust",
        "queuesRegistered": REGISTRY.len(),
        "consuming": false,
    }))
}

async fn ready(State(state): State<HealthState>) -> Response {
    let db_ok = tokio::time::timeout(Duration::from_secs(2), state.db.ping())
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);
    let redis_ok = match &state.cache {
        Some(cache) => tokio::time::timeout(Duration::from_secs(1), cache.ping())
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false),
        None => false,
    };
    // Worker readiness needs both: jobs live in Redis, work in DB.
    let ok = db_ok && redis_ok;
    (
        if ok {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(json!({
            "status": if ok { "ok" } else { "error" },
            "service": "worker",
            "runtime": "rust",
            "checks": {
                "database": if db_ok { "ok" } else { "down" },
                "redis": if redis_ok { "ok" } else { "down" },
            },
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
    let drain = DrainPolicy::default();
    tracing::info!(
        service = "worker",
        drain_deadline_secs = drain.deadline.as_secs(),
        "shutdown signal received, draining (no in-flight jobs in skeleton)"
    );
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--healthcheck") {
        use std::io::{Read, Write};
        let port = std::env::var("PORT").unwrap_or_else(|_| "4000".into());
        let mut stream =
            std::net::TcpStream::connect(("127.0.0.1", port.parse::<u16>().unwrap_or(4000)))?;
        stream.write_all(b"GET /api/health HTTP/1.0\r\n\r\n")?;
        let mut buf = String::new();
        stream.read_to_string(&mut buf)?;
        if buf.contains("200") {
            return Ok(());
        }
        anyhow::bail!("healthcheck failed: {buf}");
    }

    ecomate_core::observability::init_tracing(Service::Worker.name());

    let pool_config = PoolConfig::from_env(DbKind::Tenant)?;
    PoolConfig::check_budget(std::slice::from_ref(&pool_config))?;
    let db = Arc::new(DbPool::connect_lazy(pool_config)?);
    {
        let db = Arc::clone(&db);
        tokio::spawn(async move { db.prewarm().await });
    }

    let cache = match tokio::time::timeout(Duration::from_secs(3), Cache::from_env()).await {
        Ok(Ok(cache)) => {
            tracing::info!("redis connected");
            Some(cache)
        }
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "redis unavailable at boot; readiness will fail until it answers");
            None
        }
        Err(_) => {
            tracing::warn!("redis connect timed out at boot; readiness will fail until it answers");
            None
        }
    };

    // WORKER_MODE gates processors in Node (tenant-worker only);
    // recorded here so the runtime lane inherits the exact switch.
    let mode = env_string("WORKER_MODE", "");
    let processors = REGISTRY.iter().filter(|q| q.has_processor).count();
    tracing::info!(
        worker_mode = %mode,
        queues = REGISTRY.len(),
        processors,
        "worker skeleton up: registry loaded, BullMQ consumption not yet wired (worker-runtime lane)"
    );
    for spec in REGISTRY {
        tracing::debug!(
            queue = spec.name,
            concurrency = spec.concurrency,
            has_processor = spec.has_processor,
            "queue spec"
        );
    }

    let state = HealthState { db, cache };
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/health/live", get(health))
        .merge(
            Router::new()
                .route("/api/health/ready", get(ready))
                .with_state(state),
        );

    let addr = Service::Worker.bind_addr()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, service = "worker", "listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    Ok(())
}
