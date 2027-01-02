//! tenant-api binary assembly (wave 3 lane A): thin main wiring the
//! crates into the Node service shape — config fail-closed, tenant DB
//! pool, Redis cache (degraded-correct), tenant registry poller,
//! tenant middleware, session guard, all api module routers,
//! socketioxide gateway at `/api/socket.io`, health/live/ready,
//! correlation id, graceful shutdown (PLAN §2/§7/§9).
//!
//! Wave 5 lane B: inbox DB seams + BullMQ enqueue producer +
//! tenant ticket mint wired. Wave 6 sweep: every tenant module
//! router merged (1,185/1,185 routes registered); sweep handlers
//! honest 501 until SQL legs land. No live DB/Redis proof yet.

mod http_middleware;
mod registry;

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
use ecomate_api::guard::{
    CentralAuthClient, CentralAuthConfig, GuardState, PgProfileStore, SubscriptionState,
    subscription_guard,
};
use ecomate_api::inbox::{self, InboxService, InboxState, PublishFn, SocketSend};
use ecomate_api::orders::{self, OrdersState};
use ecomate_api::tenant_middleware::{TenantMiddlewareState, TenantRegistry, tenant_middleware};
use ecomate_api::{
    access_presets, activity_logs, app_root, attendance_devices, billing, blocked_entries,
    business_analytics, cache_purge, campaigns, channel_entities, cod_mismatch, courier_extra,
    delivery_areas, departments, designations, dispatch, entitlements, exchange,
    expense_categories, exports, hr_extra, hr_ledgers, hr_schedule, import, inbox_extra,
    job_applications, job_postings, marketing, media, notifications, observability, order_sms,
    orders_extra, packing, permissions, pos_analytics, provisioning, rate_limit, referrals,
    refunds, returns, reviews, rtn, sales_channel, scanner, search, security, security_dashboard,
    settings, shipment, shipping, store_locations, tasks, tenancy, tenant_auth, tenant_backup,
    tenant_domains, tenant_migration, tenant_subscription, tracking, users,
};
use ecomate_api::{courier, hr, payments, pos, realtime, settlement, stock, stores, warehouses};
use ecomate_cache::{Cache, INBOX_EVENT_CHANNEL};
use ecomate_core::config::{Service, env_string};
use ecomate_core::observability::init_tracing;
use ecomate_db::{DbKind, DbPool, PoolConfig};
use ecomate_domain::tenancy::TenantDomainConfig;
use ecomate_realtime::{
    InboxSeams, MarkReadInput, RealtimeConfig, ResumeInput, ResumeOutput, SendInput,
};
use ecomate_worker::producer::JobProducer;
use serde_json::{Value, json};

/// Store-sync enqueue adapter (wave 16): SyncRun row first
/// (Node runs.begin, RUNNING/MANUAL), then BullMQ enqueue with
/// Node queue/job/payload/jobId. sync-all creates the batch run;
/// per-store child fan-out stays a named gap (processor sweep).
struct StoreSyncEnqueuer {
    db: Arc<DbPool>,
    producer: JobProducer,
}

#[async_trait::async_trait]
impl ecomate_api::stores::SyncEnqueuer for StoreSyncEnqueuer {
    async fn enqueue(
        &self,
        tenant: uuid::Uuid,
        store_id: &str,
        kind: &str,
    ) -> Result<String, String> {
        let scope = match kind {
            "stock-sync" => "STOCK",
            "sync" | "sync-product" | "sync-all" => "PRODUCT",
            other => return Err(format!("unknown store sync kind: {other}")),
        };
        let run_id = uuid::Uuid::new_v4();
        let correlation_id = uuid::Uuid::new_v4();
        let store_owned = (!store_id.is_empty()).then(|| store_id.to_string());
        ecomate_db::with_tenant(&self.db, tenant, ecomate_db::TxOptions::default(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    "INSERT INTO \"SyncRun\" (tenant_id, id, scope, status, \
                         \"triggerType\", \"storeId\", \"initiatedById\", \"windowDays\", \
                         \"wideningReason\", \"correlationId\", \"parentRunId\", metadata, \
                         \"startedAt\", \"createdAt\") VALUES ($1::uuid, $2, $3, 'RUNNING', \
                         'MANUAL', $4, NULL, NULL, NULL, $5, NULL, NULL, now(), now())",
                )
                .bind(tenant)
                .bind(run_id.to_string())
                .bind(scope)
                .bind(&store_owned)
                .bind(correlation_id.to_string())
                .execute(&mut *conn)
                .await
                .map_err(|e| {
                    ecomate_api::seam_impls::SeamDbError(format!("sync run insert failed: {e}"))
                })?;
                Ok::<_, ecomate_api::seam_impls::SeamDbError>(())
            })
        })
        .await
        .map_err(|e| e.0)?;
        self.producer
            .enqueue_store_sync(&tenant.to_string(), store_id, kind, &run_id.to_string())
            .await
    }

    fn supports_import_enqueue(&self) -> bool {
        true
    }

    async fn enqueue_import_pages(
        &self,
        tenant: uuid::Uuid,
        store_id: &str,
        batch_run_id: &str,
        pages: &[Value],
    ) -> Result<(), String> {
        self.producer
            .enqueue_import_pages(&tenant.to_string(), store_id, batch_run_id, pages)
            .await
    }

    fn supports_job_enqueue(&self) -> bool {
        true
    }

    /// Generic Node job enqueue (wave 25): payload tenantId is
    /// OVERWRITTEN with the resolved tenant (never trust caller
    /// payload — worker trusts envelope tenantId); queue/job/
    /// jobId verbatim from caller, producer applies Node options
    /// (marketing attempts/backoff override in JobProducer).
    async fn enqueue_job(
        &self,
        tenant: uuid::Uuid,
        queue: &str,
        job: &str,
        mut payload: Value,
        job_id: &str,
    ) -> Result<String, String> {
        match payload.as_object_mut() {
            Some(obj) => {
                obj.insert("tenantId".to_string(), Value::String(tenant.to_string()));
            }
            None => {
                return Err(format!(
                    "enqueue_job payload for {queue}/{job} is not an object"
                ));
            }
        }
        self.producer.enqueue_job(queue, job, payload, job_id).await
    }
}

/// Tenant-backup enqueue adapter: Node `queue.add('backup'|
/// 'restore', tenantJobPayload(...), {jobId, attempts: 1,
/// removeOnComplete: true, removeOnFail: true})` on queue
/// `tenant-backup`. The shared JobProducer has no remove-bool
/// leg, so completed/failed jobs are kept by count (100/1000)
/// instead of removed — jobId/payload/attempts are exact; the
/// retention difference is a named gap, never a fake enqueue.
struct TenantBackupEnqueuer {
    producer: JobProducer,
}

#[async_trait::async_trait]
impl tenant_backup::TenantBackupEnqueuer for TenantBackupEnqueuer {
    async fn enqueue(
        &self,
        tenant: uuid::Uuid,
        tenant_slug: &str,
        operation: &str,
        backup_id: &str,
    ) -> Result<String, String> {
        let (job_name, payload, job_id) =
            tenant_backup::enqueue_spec(tenant, tenant_slug, operation, backup_id)?;
        self.producer
            .enqueue_with_options("tenant-backup", job_name, payload, Some(&job_id), 1, 2000)
            .await
    }
}

/// Provisioning queue-purge adapter: BullMQ removal lives in
/// ecomate-worker (Node TenantDataService.removeTenantJobs).
struct ProvisioningQueuePurger {
    producer: JobProducer,
}

#[async_trait::async_trait]
impl provisioning::QueuePurger for ProvisioningQueuePurger {
    async fn remove_tenant_jobs(&self, tenant_id: &str) -> usize {
        self.producer.remove_tenant_jobs(tenant_id).await
    }
}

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

/// Inbox publish seam -> socketioxide `/inbox` namespace with Node
/// room routing (`tenant:{id}:admin` /
/// `tenant:{id}:conversation:{id}`, internal notes admin-only).
fn inbox_publish(io: socketioxide::SocketIo) -> PublishFn {
    Arc::new(move |event: Value| {
        let io = io.clone();
        tokio::spawn(async move {
            ecomate_realtime::publish_inbox_event(&io, event).await;
        });
    })
}

/// Worker settle bridge: the inbox-send worker runs in another
/// process and settles QUEUED -> SENT/FAILED in the DB; without
/// this, clients learned only on their 5s refetch poll. The worker
/// publishes the event JSON on INBOX_EVENT_CHANNEL; each replica
/// fans it out to its own sockets (room routing + internal-note
/// guard stay in publish_inbox_event). Reconnects forever with a
/// short backoff; a missed event is healed by the client poll.
fn spawn_inbox_event_bridge(cache: Cache, io: socketioxide::SocketIo) {
    tokio::spawn(async move {
        loop {
            match cache.subscribe(&[INBOX_EVENT_CHANNEL]).await {
                Ok(mut pubsub) => {
                    tracing::info!("inbox settle bridge subscribed");
                    let mut stream = pubsub.on_message();
                    loop {
                        let next = std::future::poll_fn(|cx| {
                            futures_core::Stream::poll_next(std::pin::Pin::new(&mut stream), cx)
                        })
                        .await;
                        let Some(msg) = next else {
                            break;
                        };
                        let Ok(payload) = msg.get_payload::<String>() else {
                            continue;
                        };
                        match serde_json::from_str::<Value>(&payload) {
                            Ok(event) => {
                                ecomate_realtime::publish_inbox_event(&io, event).await;
                            }
                            Err(error) => {
                                tracing::warn!(%error, "inbox settle bridge: bad payload");
                            }
                        }
                    }
                    tracing::warn!("inbox settle bridge stream ended; resubscribing");
                }
                Err(error) => {
                    tracing::warn!(%error, "inbox settle bridge subscribe failed; retrying");
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

/// Boot-env config only until first registry poll; registry
/// `domains` is authoritative after. Fail-closed: no literal
/// domain default (exact host rows still resolve).
fn domain_config_from_env() -> TenantDomainConfig {
    let bases = env_string("SAAS_BASE_DOMAINS", "");
    let parsed: Vec<String> = bases
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let mut primary = env_string("SAAS_PRIMARY_DOMAIN", "").trim().to_lowercase();
    if primary.is_empty() {
        primary = parsed.first().cloned().unwrap_or_default();
    }
    let mut config = TenantDomainConfig::from_primary(&primary);
    if !parsed.is_empty() {
        config.base_domains = parsed;
        if !config.base_domains.contains(&config.primary_domain) {
            config.base_domains.insert(0, config.primary_domain.clone());
        }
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
    // Migration boot gate (db-migrate Rust port): embedded tenant
    // migrations auto-apply on staging; production applies only
    // with ECOMATE_MIGRATE_PROD_APPROVED=1 (Boss review), else
    // pending migrations fail boot closed. Swarm ignores compose
    // depends_on, so this in-process gate — not service ordering —
    // is the fail-closed guarantee. Advisory lock serialises
    // replicas; already-applied is a cheap no-op.
    ecomate_migrate::boot_gate("backend").await?;

    let pool_config = PoolConfig::from_env(DbKind::Tenant)?;
    PoolConfig::check_budget(std::slice::from_ref(&pool_config))?;
    let db = Arc::new(DbPool::connect_lazy(pool_config)?);
    // Fatal boot gate (pre-AI): BYPASSRLS/superuser tenant role
    // refuses boot here in main, not in a spawned prewarm task
    // whose panic would only kill that task.
    db.assert_tenant_role_safe().await;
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

    // BullMQ producer (vendored client, Node wire): inbox-send
    // enqueue seam shared by HTTP postMessage + socket send.
    let producer = JobProducer::from_env();
    // Tenant-backup create/restore enqueue seam (OnceLock in
    // ecomate-api tenant_backup): without this registration the
    // handlers fail closed with a conditional 501 before any
    // row/claim mutation.
    if tenant_backup::register_enqueue_seam(Arc::new(TenantBackupEnqueuer {
        producer: producer.clone(),
    })) {
        tracing::info!("tenant-backup enqueue seam wired (queue tenant-backup)");
    } else {
        tracing::warn!("tenant-backup enqueue seam already registered; keeping first");
    }
    let enqueue_send: ecomate_api::inbox::EnqueueFn = {
        let producer = producer.clone();
        Arc::new(
            move |tenant_id: String, message_id: String, queued_generation: String| {
                producer.spawn_inbox_send(tenant_id, message_id, queued_generation);
            },
        )
    };

    // Inbox DB seams for the realtime gateway (assert/staff-name/
    // send/mark-read/resume) over the same repo as HTTP handlers.
    // Wave 16 seam bodies: cipher (Node AES-256-GCM; absent key =
    // seams stay None, honest 501), tenant media storage, store
    // sync enqueue. No secret material logged.
    let cipher: Option<Arc<ecomate_api::seam_impls::AppCipherAdapter>> =
        match ecomate_api::seam_impls::cipher_from_env() {
            Ok(c) => {
                tracing::info!("credential cipher wired (APP_ENCRYPTION_KEY)");
                Some(c)
            }
            Err(reason) => {
                tracing::warn!(%reason, "credential cipher not wired; credential writes stay 501");
                None
            }
        };
    let media_storage: Arc<dyn ecomate_api::media::MediaStorage> = Arc::new(
        ecomate_api::seam_impls::TenantMediaStorage::new(Arc::clone(&db)),
    );
    let sync_enqueue: Arc<dyn ecomate_api::stores::SyncEnqueuer> = Arc::new(StoreSyncEnqueuer {
        db: Arc::clone(&db),
        producer: producer.clone(),
    });

    let inbox_service = InboxService::new(Arc::clone(&db), Some(Arc::clone(&enqueue_send)));
    let seams = {
        let svc = inbox_service.clone();
        let assert_svc = svc.clone();
        let name_svc = svc.clone();
        let send_svc = svc.clone();
        let read_svc = svc.clone();
        let resume_svc = svc;
        InboxSeams {
            assert_conversation: Some(Arc::new(move |(tenant, conv): (String, String)| {
                let svc = assert_svc.clone();
                Box::pin(async move { svc.assert_conversation(&tenant, &conv).await })
            })),
            staff_name: Some(Arc::new(move |(tenant, user): (String, String)| {
                let svc = name_svc.clone();
                Box::pin(async move { svc.staff_name(&tenant, &user).await })
            })),
            send: Some(Arc::new(move |input: SendInput| {
                let svc = send_svc.clone();
                Box::pin(async move {
                    svc.send_socket(SocketSend {
                        tenant_id: input.tenant_id,
                        actor: input.actor,
                        user_id: input.user_id,
                        conversation_id: input.conversation_id,
                        body: input.body,
                        direction: input.direction,
                        client_message_id: input.client_message_id,
                        reply_to_message_id: input.reply_to_message_id,
                        attachment: input.attachment,
                        catalog_product_ids: input.catalog_product_ids,
                    })
                    .await
                })
            })),
            mark_read: Some(Arc::new(move |input: MarkReadInput| {
                let svc = read_svc.clone();
                Box::pin(async move {
                    svc.mark_read(&input.tenant_id, &input.actor, &input.conversation_id)
                        .await
                })
            })),
            resume: Some(Arc::new(move |input: ResumeInput| {
                let svc = resume_svc.clone();
                Box::pin(async move {
                    svc.resume(
                        &input.tenant_id,
                        input.conversation_id.as_deref(),
                        input.cursor.as_deref(),
                        input.public_only,
                        input.limit,
                    )
                    .await
                    .map(|page| ResumeOutput {
                        messages: page.messages,
                        next_cursor: page.next_cursor,
                    })
                })
            })),
        }
    };
    let (socket_layer, io) = ecomate_realtime::socket_layer_with(RealtimeConfig::from_env(), seams);
    inbox_service.set_publish(inbox_publish(io.clone()));
    // Worker QUEUED -> SENT/FAILED settle patches arrive over
    // Redis; without a cache handle the client 5s poll still heals.
    match &cache {
        Some(cache) => spawn_inbox_event_bridge(cache.clone(), io.clone()),
        None => tracing::warn!(
            "redis unavailable at boot; inbox settle bridge off, client poll heals ticks"
        ),
    }

    let orders_state = Arc::new(OrdersState {
        db: Arc::clone(&db),
    });
    let inbox_state = Arc::new(InboxState {
        db: Arc::clone(&db),
        publish: Some(inbox_publish(io.clone())),
        enqueue_send: Some(enqueue_send),
        provider_available: false,
    });
    let modules = Router::new()
        .merge(catalog::router(CatalogState {
            db: Arc::clone(&db),
        }))
        .merge(orders::router(Arc::clone(&orders_state)))
        .merge(inbox::router(Arc::clone(&inbox_state)))
        .merge(accounting::router(AccountingState {
            db: Arc::clone(&db),
        }))
        .merge(analytics::router(AnalyticsState {
            db: Arc::clone(&db),
        }))
        .merge(stock::routes(stock::StockState {
            db: Arc::clone(&db),
        }))
        .merge(payments::routes(payments::PaymentsState {
            db: Arc::clone(&db),
            cipher: cipher
                .clone()
                .map(|c| c as Arc<dyn ecomate_api::settings::SecretCipher>),
        }))
        .merge(warehouses::routes(warehouses::WarehousesState {
            db: Arc::clone(&db),
        }))
        .merge(settlement::routes(settlement::SettlementState {
            db: Arc::clone(&db),
        }))
        .merge(courier::routes(courier::CourierState {
            db: Arc::clone(&db),
            cipher: cipher
                .clone()
                .map(|c| c as Arc<dyn ecomate_api::stores::CredentialCipher>),
            provider: Some(Arc::new(
                ecomate_integrations::outbound::provider::ProviderHttp::new(),
            )),
        }))
        .merge(stores::routes(stores::StoresState {
            db: Arc::clone(&db),
            cipher: cipher
                .clone()
                .map(|c| c as Arc<dyn ecomate_api::stores::CredentialCipher>),
            provider: Some(Arc::new(
                ecomate_integrations::outbound::provider::ProviderHttp::new(),
            )),
            sync_enqueue: Some(Arc::clone(&sync_enqueue)),
        }))
        .merge(hr::routes(hr::HrState {
            db: Arc::clone(&db),
        }))
        .merge(pos::routes(pos::PosState {
            db: Arc::clone(&db),
        }))
        .merge(access_presets::routes(access_presets::AccessPresetsState {
            db: Arc::clone(&db),
        }))
        .merge(activity_logs::routes(activity_logs::ActivityLogsState {
            db: Arc::clone(&db),
        }))
        .merge(app_root::routes())
        .merge(attendance_devices::routes(
            attendance_devices::AttendanceDevicesState {
                db: Arc::clone(&db),
            },
        ))
        .merge(billing::routes(billing::BillingState {
            db: Arc::clone(&db),
        }))
        .merge(blocked_entries::routes(
            blocked_entries::BlockedEntriesState {
                db: Arc::clone(&db),
            },
        ))
        .merge(business_analytics::routes(
            business_analytics::BusinessAnalyticsState {
                db: Arc::clone(&db),
            },
        ))
        .merge(cache_purge::routes(cache_purge::CachePurgeState {
            db: Arc::clone(&db),
        }))
        .merge(campaigns::routes(campaigns::CampaignsState {
            db: Arc::clone(&db),
        }))
        .merge(channel_entities::routes(
            channel_entities::ChannelEntitiesState {
                db: Arc::clone(&db),
            },
        ))
        .merge(cod_mismatch::routes(cod_mismatch::CodMismatchState {
            db: Arc::clone(&db),
        }))
        .merge(courier_extra::routes(courier_extra::CourierExtraState {
            db: Arc::clone(&db),
        }))
        .merge(delivery_areas::routes(delivery_areas::DeliveryAreasState {
            db: Arc::clone(&db),
        }))
        .merge(departments::routes(departments::DepartmentsState {
            db: Arc::clone(&db),
        }))
        .merge(designations::routes(designations::DesignationsState {
            db: Arc::clone(&db),
        }))
        .merge(dispatch::routes(dispatch::DispatchState {
            db: Arc::clone(&db),
        }))
        .merge(entitlements::routes(entitlements::EntitlementsState {
            db: Arc::clone(&db),
            storage: Some(Arc::clone(&media_storage)),
            registry: registry.clone(),
        }))
        .merge(exchange::routes(exchange::ExchangeState {
            db: Arc::clone(&db),
        }))
        .merge(expense_categories::routes(
            expense_categories::ExpenseCategoriesState {
                db: Arc::clone(&db),
            },
        ))
        .merge(hr_extra::routes(hr_extra::HrExtraState {
            db: Arc::clone(&db),
        }))
        .merge(hr_ledgers::routes(hr_ledgers::HrLedgersState {
            db: Arc::clone(&db),
        }))
        .merge(hr_schedule::routes(hr_schedule::HrScheduleState {
            db: Arc::clone(&db),
        }))
        .merge(import::routes(import::ImportState {
            db: Arc::clone(&db),
        }))
        .merge(exports::routes(exports::ExportsState {
            db: Arc::clone(&db),
        }))
        .merge(inbox_extra::routes(Arc::clone(&inbox_state)))
        .merge(job_applications::routes(
            job_applications::JobApplicationsState {
                db: Arc::clone(&db),
            },
        ))
        .merge(job_postings::routes(job_postings::JobPostingsState {
            db: Arc::clone(&db),
        }))
        .merge(marketing::routes(marketing::MarketingState {
            db: Arc::clone(&db),
            cipher: cipher
                .clone()
                .map(|c| c as Arc<dyn ecomate_api::stores::CredentialCipher>),
            provider: Some(Arc::new(
                ecomate_integrations::outbound::provider::ProviderHttp::new(),
            )),
            sync_enqueue: Some(Arc::clone(&sync_enqueue)),
        }))
        .merge(notifications::routes(notifications::NotificationsState {
            db: Arc::clone(&db),
        }))
        .merge(observability::routes(observability::ObservabilityState {
            db: Arc::clone(&db),
        }))
        .merge(order_sms::routes(order_sms::OrderSmsState {
            db: Arc::clone(&db),
        }))
        .merge(orders_extra::routes(Arc::clone(&orders_state)))
        .merge(packing::routes(packing::PackingState {
            db: Arc::clone(&db),
        }))
        .merge(permissions::routes())
        .merge(pos_analytics::routes(pos_analytics::PosAnalyticsState {
            db: Arc::clone(&db),
        }))
        .merge(provisioning::routes(provisioning::ProvisioningState {
            db: Arc::clone(&db),
            cache: cache.clone(),
            registry: registry.clone(),
            queue_purger: Some(Arc::new(ProvisioningQueuePurger {
                producer: producer.clone(),
            })),
        }))
        .merge(rate_limit::routes())
        .merge(referrals::routes(referrals::ReferralsState {
            db: Arc::clone(&db),
        }))
        .merge(refunds::routes(refunds::RefundsState {
            db: Arc::clone(&db),
            cipher: cipher
                .clone()
                .map(|c| c as Arc<dyn ecomate_api::stores::CredentialCipher>),
            provider: Some(Arc::new(
                ecomate_integrations::outbound::provider::ProviderHttp::new(),
            )),
        }))
        .merge(returns::routes(returns::ReturnsState {
            db: Arc::clone(&db),
        }))
        .merge(reviews::routes(reviews::ReviewsState {
            db: Arc::clone(&db),
        }))
        .merge(rtn::routes(rtn::RtnState {
            db: Arc::clone(&db),
        }))
        .merge(sales_channel::routes(sales_channel::SalesChannelState {
            db: Arc::clone(&db),
        }))
        .merge(scanner::routes(scanner::ScannerState {
            db: Arc::clone(&db),
        }))
        .merge(search::routes(search::SearchState {
            db: Arc::clone(&db),
        }))
        .merge(security::routes(security::SecurityState {
            db: Arc::clone(&db),
        }))
        .merge(security_dashboard::routes(
            security_dashboard::SecurityDashboardState {
                db: Arc::clone(&db),
            },
        ))
        .merge(shipment::routes(shipment::ShipmentState {
            db: Arc::clone(&db),
        }))
        .merge(shipping::routes(shipping::ShippingState {
            db: Arc::clone(&db),
        }))
        .merge(store_locations::routes(
            store_locations::StoreLocationsState {
                db: Arc::clone(&db),
            },
        ))
        .merge(tasks::routes(tasks::TasksState {
            db: Arc::clone(&db),
        }))
        .merge(tenancy::routes(tenancy::TenancyState {
            db: Arc::clone(&db),
            registry: registry.clone(),
        }))
        .merge(tenant_auth::routes(tenant_auth::TenantAuthState {
            db: Arc::clone(&db),
        }))
        .merge(tenant_backup::routes(tenant_backup::TenantBackupState {
            db: Arc::clone(&db),
        }))
        .merge(tenant_domains::routes(tenant_domains::TenantDomainsState {
            db: Arc::clone(&db),
        }))
        .merge(tenant_migration::routes(
            tenant_migration::TenantMigrationState {
                db: Arc::clone(&db),
            },
        ))
        .merge(tenant_subscription::routes(
            tenant_subscription::TenantSubscriptionState {
                db: Arc::clone(&db),
            },
        ))
        .merge(tracking::routes(tracking::TrackingState {
            db: Arc::clone(&db),
        }))
        .merge(users::routes(users::UsersState {
            db: Arc::clone(&db),
        }))
        .merge(media::routes(media::MediaState {
            db: Arc::clone(&db),
            storage: Some(Arc::clone(&media_storage)),
            derivatives: None,
        }))
        .merge(settings::routes(settings::SettingsState {
            db: Arc::clone(&db),
            cipher: cipher
                .clone()
                .map(|c| c as Arc<dyn ecomate_api::settings::SecretCipher>),
        }))
        .merge(realtime::router());

    let subscription_state = SubscriptionState::new(
        Arc::clone(&db),
        env_string("NODE_ENV", "development") != "production",
    );

    // Node order: tenant middleware -> correlation -> tenant guard
    // -> subscription guard -> limit guard -> session/roles/
    // feature/permissions guard -> handlers. Axum layers run
    // outermost-last-added first, so add in reverse.
    let modules = modules
        .layer(axum::middleware::from_fn_with_state(
            guard_state,
            http_middleware::guard_layer,
        ))
        .layer(axum::middleware::from_fn_with_state(
            subscription_state,
            subscription_guard,
        ))
        .layer(axum::middleware::from_fn(http_middleware::require_tenant))
        .layer(axum::middleware::from_fn(
            http_middleware::tenant_context_arc,
        ))
        .layer(axum::middleware::from_fn(http_middleware::correlation_id))
        .layer(axum::middleware::from_fn_with_state(
            tenant_state,
            tenant_middleware,
        ))
        .layer(axum::middleware::from_fn_with_state(
            ecomate_core::perf::PerfLimits::new(512).map_err(anyhow::Error::msg)?,
            ecomate_core::perf::perf_layer,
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
        .layer(socket_layer)
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::catch_panic,
        ))
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::request_log,
        ))
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::correlation_id,
        ));

    let addr = Service::TenantApi.bind_addr()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, service = "tenant-api", "listening");
    ecomate_core::perf::serve_with_drain_ceiling(
        listener,
        app,
        shutdown_signal(),
        ecomate_core::perf::DRAIN_CEILING,
    )
    .await?;
    Ok(())
}
