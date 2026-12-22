//! worker binary skeleton (wave 3 lane A): config fail-closed,
//! tenant DB pool, Redis reachability, queue registry inventory,
//! health surface, graceful drain. BullMQ consumption itself is
//! the worker-runtime lane (WORKER-QUEUES.md: wire compatibility
//! via bullmq-official spike) — this skeleton never fake-consumes:
//! it logs the exact queues it WILL claim and stays health-only
//! until that lane lands.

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
use ecomate_worker::queues::{DrainPolicy, EmailJob, REGISTRY};
use ecomate_worker::runtime::{
    BoxFuture, EmailSender, ProcessError, Processors, WorkerRuntime, redis_url_from_env,
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone)]
struct HealthState {
    db: Arc<DbPool>,
    cache: Option<Cache>,
    consuming: Arc<AtomicBool>,
    claimed: Arc<Vec<&'static str>>,
}

/// SaaS relay email seam (Node sendViaRelay contract). Claimed
/// ONLY when WORKER_RUST_EMAIL=relay: Node config resolve
/// (BYO/disabled/balance) is not ported yet, so relay-only claim
/// is an explicit operator opt-in for SAAS-mode tenants.
struct RelayEmail {
    base: String,
    secret: String,
    client: reqwest::Client,
}

impl EmailSender for RelayEmail {
    fn send<'a>(
        &'a self,
        job: &'a EmailJob,
        reference: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let html = job.html();
            let body = json!({
                "tenantId": job.tenant_id,
                "to": job.to,
                "subject": job.subject.as_deref().unwrap_or("No subject"),
                "html": if html.is_empty() { None } else { Some(html) },
                "text": job.context.as_ref().and_then(|c| c.text.clone()),
                "reference": reference,
            });
            let resp = self
                .client
                .post(format!("{}/internal/saas-smtp/send", self.base))
                .header("x-platform-service-token", &self.secret)
                .json(&body)
                .timeout(Duration::from_secs(15))
                .send()
                .await
                .map_err(|e| ProcessError::Retryable(format!("platform_unavailable: {e}")))?;
            if !resp.status().is_success() {
                return Err(ProcessError::Retryable(format!(
                    "platform_unavailable: relay status {}",
                    resp.status()
                )));
            }
            let v: Value = resp
                .json()
                .await
                .map_err(|e| ProcessError::Retryable(format!("platform_unavailable: {e}")))?;
            if v.get("sent").and_then(Value::as_bool) == Some(true) {
                return Ok(v);
            }
            // Node reason -> Unrecoverable mapping (processor switch).
            let reason = v.get("reason").and_then(Value::as_str).unwrap_or("unknown");
            let msg = match reason {
                "email_balance_exhausted" => {
                    "email_balance_exhausted: the email balance is empty — top up from the SMTP page to keep sending"
                }
                "saas_smtp_disabled" => {
                    "saas_smtp_disabled: SaaS SMTP is disabled on the platform — switch to Own SMTP or contact support"
                }
                "tenant_suspended" => {
                    "tenant_suspended: this workspace is suspended, cancelled or deleted"
                }
                other => {
                    return Err(ProcessError::Unrecoverable(format!(
                        "{other}: relay refused send"
                    )));
                }
            };
            Err(ProcessError::Unrecoverable(msg.into()))
        })
    }
}

async fn health(State(state): State<HealthState>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "worker",
        "runtime": "rust",
        "queuesRegistered": REGISTRY.len(),
        "consuming": state.consuming.load(Ordering::SeqCst),
        "claimedQueues": &*state.claimed,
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

    // Runtime: claim only queues with wired seams. Email relay
    // opt-in via WORKER_RUST_EMAIL=relay + platform env; tracking
    // and stock-sync seams land with their service ports.
    let mut processors = Processors::default();
    // Wave 7 opt-ins: import fail-loud claim (identical Node
    // semantics) and repeatable registration (idempotent upsert,
    // same scheduler ids Node uses — safe beside Node).
    if env_string("WORKER_RUST_IMPORT", "") == "fail-loud" {
        processors.import_fail_loud = true;
    }
    if env_string("WORKER_RUST_SCHEDULERS", "") == "register" {
        match ecomate_worker::runtime::register_repeatables(
            &redis_url_from_env(),
            &ecomate_worker::runtime::node_repeatables(),
        )
        .await
        {
            Ok(ids) => tracing::info!(schedulers = ?ids, "repeatables registered"),
            Err(e) => tracing::error!(error = %e, "repeatable registration failed"),
        }
    }
    if env_string("WORKER_RUST_EMAIL", "") == "relay" {
        let base = env_string("PLATFORM_API_URL", "");
        let secret = env_string("INTERNAL_SERVICE_SECRET", "");
        if !base.is_empty() && !secret.is_empty() {
            processors.email = Some(Arc::new(RelayEmail {
                base: base.trim_end_matches('/').to_string(),
                secret,
                client: reqwest::Client::new(),
            }));
        } else {
            tracing::warn!(
                "WORKER_RUST_EMAIL=relay but PLATFORM_API_URL/INTERNAL_SERVICE_SECRET missing; email not claimed"
            );
        }
    }
    let consuming = Arc::new(AtomicBool::new(false));
    let mut claimed: Vec<&'static str> = Vec::new();
    let runtime = if processors.claimed_queues().is_empty() {
        tracing::info!("no processor seams wired; health-only, consuming=false");
        None
    } else {
        match WorkerRuntime::start(&redis_url_from_env(), processors).await {
            Ok(rt) => {
                claimed = rt.claimed_queues().to_vec();
                consuming.store(rt.consuming(), Ordering::SeqCst);
                tracing::info!(claimed = ?claimed, "worker runtime consuming");
                Some(rt)
            }
            Err(e) => {
                tracing::error!(error = %e, "worker runtime failed to start; health-only");
                None
            }
        }
    };

    let state = HealthState {
        db,
        cache,
        consuming: Arc::clone(&consuming),
        claimed: Arc::new(claimed),
    };
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/health/live", get(health))
        .route("/api/health/ready", get(ready))
        .with_state(state);

    let addr = Service::Worker.bind_addr()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, service = "worker", "listening");
    // Health surface only; queue drain keeps DrainPolicy (25s).
    ecomate_core::perf::serve_with_drain_ceiling(
        listener,
        app,
        shutdown_signal(),
        ecomate_core::perf::DRAIN_CEILING,
    )
    .await?;
    consuming.store(false, Ordering::SeqCst);
    if let Some(rt) = runtime {
        rt.shutdown(DrainPolicy::default()).await;
    }
    Ok(())
}
