//! tenant-api binary assembly (wave 3 lane A): thin main wiring the
//! crates into the Node service shape — config fail-closed, tenant DB
//! pool, Redis cache (degraded-correct), tenant registry poller,
//! tenant middleware, session guard, all api module routers,
//! socketioxide gateway at `/api/socket.io`, health/live/ready,
//! correlation id, graceful shutdown (PLAN §2/§7/§9).
//!
//! Known assembly gaps (named, not silent): per-route RouteMeta
//! table (interim selector in http_middleware), subscription/limit
//! guards, inbox enqueue seam (worker lane), realtime ticket
//! verification (spike placeholder in ecomate-realtime).

mod http_middleware;
mod registry;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use ecomate_api::accounting::{self, AccountingState};
use ecomate_api::analytics::{self, AnalyticsState};
use ecomate_api::catalog::{self, CatalogState};
use ecomate_api::guard::{CentralAuthClient, CentralAuthConfig, GuardState, PgProfileStore};
use ecomate_api::inbox::{self, InboxState, PublishFn};
use ecomate_api::orders::{self, OrdersState};
use ecomate_api::tenant_middleware::{TenantMiddlewareState, TenantRegistry, tenant_middleware};
use ecomate_api::{courier, hr, payments, pos, settlement, stock, stores, warehouses};
use ecomate_cache::Cache;
use ecomate_core::config::{Service, env_string};
use ecomate_core::observability::init_tracing;
use ecomate_db::{DbKind, DbPool, PoolConfig};
use ecomate_domain::tenancy::TenantDomainConfig;
use serde_json::{Value, json};

/// Readiness dependencies.
#[derive(Clone)]
struct HealthState {
    db: Arc<DbPool>,
    cache: Option<Cache>,
    registry: TenantRegistry,
}

async fn health() -> Json<Value> {
    Json(json!({"status": "ok", "service": "tenant-api", "runtime": "rust"}))
}

/// Readiness: DB must answer (fail, never fall back); Redis is
/// degraded-correct per PLAN §5, reported but not gating.
async fn ready(State(state): State<HealthState>) -> Response {
    let db_ok = tokio::time::timeout(Duration::from_secs(2), state.db.ping())
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);
    let redis = match &state.cache {
        Some(cache) => {
            if tokio::time::timeout(Duration::from_secs(1), cache.ping())
                .await
                .map(|r| r.is_ok())
                .unwrap_or(false)
            {
                "ok"
            } else {
                "down"
            }
        }
        None => "disabled",
    };
    let tenants = state.registry.snapshot().by_id.len();
    let body = json!({
        "status": if db_ok { "ok" } else { "error" },
        "service": "tenant-api",
        "runtime": "rust",
        "checks": {"database": if db_ok { "ok" } else { "down" }, "redis": redis},
        "registryTenants": tenants,
    });
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(body)).into_response()
}

/// Inbox publish seam -> socketioxide `/inbox` namespace, Node room
/// `${tenantId}:${conversationId}`, event name = payload `type`.
fn inbox_publish(io: socketioxide::SocketIo) -> PublishFn {
    Arc::new(move |event: Value| {
        let io = io.clone();
        tokio::spawn(async move {
            let Some(ns) = io.of(ecomate_realtime::INBOX_NS) else {
                return;
            };
            let event_name = event
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("inbox.updated")
                .to_string();
            let tenant = event
                .get("tenantId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let room = match event.get("conversationId").and_then(Value::as_str) {
                Some(conv) => format!("{tenant}:{conv}"),
                None => tenant.to_string(),
            };
            if let Err(e) = ns.to(room).emit(event_name, &event).await {
                tracing::warn!(error = %e, "inbox realtime emit failed");
            }
        });
    })
}

fn domain_config_from_env() -> TenantDomainConfig {
    let primary = env_string("SAAS_PRIMARY_DOMAIN", "ecomate.bd");
    let mut config = TenantDomainConfig::from_primary(&primary);
    let bases = env_string("SAAS_BASE_DOMAINS", "");
    let parsed: Vec<String> = bases
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if !parsed.is_empty() {
        config.base_domains = parsed;
    }
    let cname = env_string("SAAS_CUSTOM_DOMAIN_CNAME", "");
    if !cname.trim().is_empty() {
        config.custom_domain_cname = cname.trim().to_lowercase();
    }
    config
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
    tracing::info!(service = "tenant-api", "shutdown signal received, draining");
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Docker HEALTHCHECK entry (distroless has no shell/curl).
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

    init_tracing(Service::TenantApi.name());

    // Config fail-closed: tenant DB URL required (Node env names),
    // pool budget checked before any listener opens.
    let pool_config = PoolConfig::from_env(DbKind::Tenant)?;
    PoolConfig::check_budget(std::slice::from_ref(&pool_config))?;
    let db = Arc::new(DbPool::connect_lazy(pool_config)?);
    {
        let db = Arc::clone(&db);
        tokio::spawn(async move { db.prewarm().await });
    }

    // Redis: degraded-correct when unreachable (PLAN §5) — boot
    // continues, readiness reports it, DB remains truth.
    let cache = match tokio::time::timeout(Duration::from_secs(3), Cache::from_env()).await {
        Ok(Ok(cache)) => {
            tracing::info!("redis cache connected");
            Some(cache)
        }
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "redis unavailable at boot; continuing degraded");
            None
        }
        Err(_) => {
            tracing::warn!("redis connect timed out at boot; continuing degraded");
            None
        }
    };

    let registry = TenantRegistry::default();
    registry::spawn_poller(registry.clone(), cache.clone());

    let node_env = env_string("NODE_ENV", "development");
    let default_tenant = if node_env != "production" {
        let id = env_string("DEFAULT_TENANT_ID", "");
        let slug = env_string("DEFAULT_TENANT_SLUG", "");
        if id.trim().is_empty() {
            None
        } else {
            Some((id, slug))
        }
    } else {
        None
    };
    let tenant_state = TenantMiddlewareState {
        registry: registry.clone(),
        env_domain_config: domain_config_from_env(),
        internal_secret: {
            let s = env_string("INTERNAL_SHARED_SECRET", "");
            if s.trim().is_empty() { None } else { Some(s) }
        },
        default_tenant,
    };

    let guard_state = GuardState {
        client: CentralAuthClient::new(CentralAuthConfig::from_env()),
        store: Arc::new(PgProfileStore::new((*db).clone())),
    };

    let (socket_layer, io) = ecomate_realtime::socket_layer();

    let modules = Router::new()
        .merge(catalog::router(CatalogState {
            db: Arc::clone(&db),
        }))
        .merge(orders::router(Arc::new(OrdersState {
            db: Arc::clone(&db),
        })))
        .merge(inbox::router(Arc::new(InboxState {
            db: Arc::clone(&db),
            publish: Some(inbox_publish(io.clone())),
            // Worker-lane seam: absent = QUEUED rows wait for the
            // stuck-send sweep, never fake-sent.
            enqueue_send: None,
            provider_available: false,
        })))
        .merge(accounting::router(AccountingState {
            db: Arc::clone(&db),
        }))
        .merge(analytics::router(AnalyticsState {
            db: Arc::clone(&db),
        }))
        .merge(stock::routes())
        .merge(payments::routes())
        .merge(warehouses::routes())
        .merge(settlement::routes())
        .merge(courier::routes())
        .merge(stores::routes())
        .merge(hr::routes())
        .merge(pos::routes());

    // Node order: tenant middleware -> correlation -> tenant guard
    // -> session/roles/feature/permissions guard -> handlers.
    // Axum layers run outermost-last-added first, so add in reverse.
    let modules = modules
        .layer(axum::middleware::from_fn_with_state(
            guard_state,
            http_middleware::guard_layer,
        ))
        .layer(axum::middleware::from_fn(http_middleware::require_tenant))
        .layer(axum::middleware::from_fn(
            http_middleware::tenant_context_arc,
        ))
        .layer(axum::middleware::from_fn(http_middleware::correlation_id))
        .layer(axum::middleware::from_fn_with_state(
            tenant_state,
            tenant_middleware,
        ));

    let health_state = HealthState {
        db: Arc::clone(&db),
        cache,
        registry,
    };
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/health/live", get(health))
        .merge(
            Router::new()
                .route("/api/health/ready", get(ready))
                .with_state(health_state),
        )
        .merge(modules)
        .fallback(http_middleware::not_found)
        .layer(socket_layer);

    let addr = Service::TenantApi.bind_addr()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, service = "tenant-api", "listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    Ok(())
}
