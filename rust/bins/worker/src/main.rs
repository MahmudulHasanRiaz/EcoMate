//! worker binary: config fail-closed, tenant DB pool, Redis
//! reachability, queue registry, BullMQ consumption via
//! ecomate-worker runtime (WORKER-QUEUES.md wire compatibility),
//! health surface, graceful drain. Processor claims are opt-in
//! via WORKER_RUST_* envs, default-enabled when WORKER_MODE=worker
//! (Node compose worker service) unless explicitly =off.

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
use ecomate_worker::producer::JobProducer;
use ecomate_worker::queues::OrderSmsJob;
use ecomate_worker::queues::{DrainPolicy, EmailJob, REGISTRY};
use ecomate_worker::runtime::{
    AppCipherAdapter, BoxFuture, CircuitAcquire, DbBackup, DbInboxSender, DbMarketingSyncer,
    DbMediaProcessor, DbSecurityAggregate, DbSecurityEvents, DbSettlementImporter, DbStorageGauge,
    DbTenantBackup, DbTrackingDispatcher, EmailSender, IntegrationsStoreProvider, MarketingState,
    OrderSmsSender, ProcessError, Processors, RelayDecision, SMS_OUTBOX_MAX_AGE_MS,
    SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS, SmsCircuit, StoreCipher, StoreSyncEngine, TenantSweep,
    WorkerRuntime, redis_url_from_env, relay_decision, relay_reference, sms_wake_jitter_ms,
};
use serde_json::{Value, json};
use std::sync::Mutex;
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

/// Order-SMS body (wave 17): log load/settle SQL + platform relay,
/// Node order-sms.processor semantics. Claimed ONLY with
/// WORKER_RUST_ORDER_SMS=relay (operator opt-in; entitlement
/// feature gate leg is a named gap — relay refusal still settles
/// honestly). Transient = Retryable (BullMQ backoff; Node
/// DelayedError equivalent not in vendored client yet).
struct RelayOrderSms {
    db: Arc<DbPool>,
    base: String,
    secret: String,
    client: reqwest::Client,
    circuit: Mutex<SmsCircuit>,
}

/// Store credential cipher for the sync engine (Node
/// AES-256-GCM via ecomate-integrations; absent key = seam
/// unwired, engine fails retryable, never plaintext).
struct EngineCipher(ecomate_integrations::seams::AppCipher);

impl StoreCipher for EngineCipher {
    fn decrypt(&self, blob: &str) -> Result<Value, String> {
        let plain = self.0.decrypt(blob)?;
        serde_json::from_str(&plain).map_err(|_| "decryption failed".to_string())
    }
}

/// Processor claim switch: explicit WORKER_RUST_* value wins
/// (`off` disables, the claim value enables, any other value is
/// honored as not-claiming); unset/empty defaults to enabled
/// when WORKER_MODE=worker (Node compose sets it on the worker
/// service only), disabled otherwise.
fn claim_enabled(var: &str, claim_value: &str, worker_mode: bool) -> bool {
    match env_string(var, "").as_str() {
        "" => worker_mode,
        v => v == claim_value,
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl RelayOrderSms {
    async fn settle(
        &self,
        tenant: uuid::Uuid,
        log_id: &str,
        sql: &'static str,
        attempts: i64,
        error: Option<String>,
        resp: Option<Value>,
    ) -> Result<(), ProcessError> {
        let log_id = log_id.to_string();
        ecomate_db::with_tenant(&self.db, tenant, ecomate_db::TxOptions::default(), |conn| {
            Box::pin(async move {
                sqlx::query(sql)
                    .bind(tenant)
                    .bind(&log_id)
                    .bind(attempts)
                    .bind(&error)
                    .bind(&resp)
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| {
                        ProcessError::Retryable(format!("order_sms_settle_failed: {e}"))
                    })?;
                Ok::<_, ProcessError>(())
            })
        })
        .await
    }
}

impl OrderSmsSender for RelayOrderSms {
    fn send<'a>(
        &'a self,
        job: &'a OrderSmsJob,
        attempt: u32,
        _max_attempts: u32,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = job
                .tenant_id
                .parse::<uuid::Uuid>()
                .map_err(|_| ProcessError::Unrecoverable("job payload missing tenantId".into()))?;
            let log_id = job.log_id.clone();
            let row = ecomate_db::with_tenant(
                &self.db,
                tenant,
                ecomate_db::TxOptions::default(),
                |conn| {
                    let log_id = log_id.clone();
                    Box::pin(async move {
                        sqlx::query_as::<_, (String, String, String, Option<String>, i64, Option<String>, Option<i64>)>(
                            "SELECT status, recipient, message, error, attempts, \"transitionId\", \
                             (EXTRACT(EPOCH FROM (now() - \"createdAt\" AT TIME ZONE 'UTC'))*1000)::bigint \
                             FROM \"OrderSmsLog\" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
                        )
                        .bind(tenant)
                        .bind(&log_id)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(|e| ProcessError::Retryable(format!("order_sms_load_failed: {e}")))
                    })
                },
            )
            .await?;
            let Some((status, recipient, message, error, row_attempts, transition_id, age_ms)) =
                row
            else {
                return Err(ProcessError::Unrecoverable(format!(
                    "order_sms_log_missing: {}",
                    job.log_id
                )));
            };
            if status == "sent" || status == "failed" {
                return Ok(json!({"ok": true, "settled": status}));
            }
            let attempts = row_attempts + 1;
            let _ = attempt;
            if let Some(tid) = transition_id {
                let exists: Option<String> = ecomate_db::with_tenant(
                    &self.db, tenant, ecomate_db::TxOptions::default(), |conn| {
                        Box::pin(async move {
                            sqlx::query_scalar(
                                "SELECT id FROM \"OrderStatusTransition\" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1",
                            ).bind(tenant).bind(&tid).fetch_optional(&mut *conn).await
                                .map_err(|e| ProcessError::Retryable(format!("order_sms_load_failed: {e}")))
                        })
                    }).await?;
                if exists.is_none() {
                    self.settle(tenant, &job.log_id,
                        "UPDATE \"OrderSmsLog\" SET status='failed', attempts=$3, error=$4, \"failedAt\"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1::uuid AND id=$2",
                        attempts, Some("transition_not_committed: order status change did not commit".into()), None).await?;
                    return Err(ProcessError::Unrecoverable(
                        "transition_not_committed".into(),
                    ));
                }
            }
            if age_ms.is_some_and(|a| a > SMS_OUTBOX_MAX_AGE_MS) {
                self.settle(tenant, &job.log_id,
                    "UPDATE \"OrderSmsLog\" SET status='failed', attempts=$3, error=$4, \"failedAt\"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1::uuid AND id=$2",
                    attempts - 1, Some("gateway_unavailable_expired: SMS stayed queued over 24h (gateway unavailable); not sent".into()), None).await?;
                return Err(ProcessError::Unrecoverable(
                    "gateway_unavailable_expired".into(),
                ));
            }
            let probe = {
                let mut c = self.circuit.lock().unwrap_or_else(|p| p.into_inner());
                match c.acquire(now_ms()) {
                    CircuitAcquire::Allowed { probe } => probe,
                    CircuitAcquire::Denied { retry_at_ms } => {
                        return Err(ProcessError::Retryable(format!(
                            "gateway_circuit_open: queued until {}",
                            retry_at_ms + sms_wake_jitter_ms(&job.log_id)
                        )));
                    }
                }
            };
            let reference = relay_reference(&job.log_id, error.as_deref(), attempts as u32);
            let relay = self
                .client
                .post(format!("{}/internal/tenant-sms/send", self.base))
                .header("x-platform-service-token", &self.secret)
                .json(&json!({"tenantId": job.tenant_id, "to": recipient,
                              "message": message, "reference": reference}))
                .timeout(Duration::from_secs(15))
                .send()
                .await;
            let result: Value = match relay {
                Ok(resp) if resp.status().is_success() => resp.json().await.unwrap_or(Value::Null),
                Ok(resp) => {
                    let msg = format!("relay HTTP {}", resp.status());
                    return self.defer(tenant, job, attempts, probe,
                        &format!("platform_unavailable: {msg}; queued for automatic retry when the gateway recovers (ref={reference})"), None).await;
                }
                Err(e) => {
                    return self.defer(tenant, job, attempts, probe,
                        &format!("platform_unavailable: {e}; queued for automatic retry when the gateway recovers (ref={reference})"), None).await;
                }
            };
            if result.get("sent").and_then(Value::as_bool).is_none() {
                return self.defer(tenant, job, attempts, probe,
                    &format!("platform_unavailable: relay returned a malformed response; queued for automatic retry when the gateway recovers (ref={reference})"), None).await;
            }
            let sent = result["sent"].as_bool().unwrap_or(false);
            let reason = result.get("reason").and_then(Value::as_str);
            match relay_decision(sent, reason, result.get("refunded").and_then(Value::as_bool)) {
                RelayDecision::SettleSent => {
                    self.circuit.lock().unwrap_or_else(|p| p.into_inner()).on_reachable();
                    let segments = result.get("segments").and_then(Value::as_i64).unwrap_or(0);
                    let remaining = result.get("remaining").cloned().unwrap_or(Value::Null);
                    let msg_id = result.get("messageId").and_then(Value::as_str).map(str::to_owned);
                    let log_id = job.log_id.clone();
                    ecomate_db::with_tenant(&self.db, tenant, ecomate_db::TxOptions::default(), |conn| {
                        Box::pin(async move {
                            sqlx::query(
                                "UPDATE \"OrderSmsLog\" SET status='sent', attempts=$3, segments=$4, \
                                 \"costUnits\"=$4, \"providerMessageId\"=$5, \"providerResponse\"=$6::jsonb, \
                                 \"remainingBalanceAfter\"=$7, \"sentAt\"=(now() AT TIME ZONE 'UTC'), error=NULL \
                                 WHERE tenant_id=$1::uuid AND id=$2",
                            ).bind(tenant).bind(&log_id).bind(attempts).bind(segments)
                             .bind(&msg_id).bind(&result).bind(&remaining)
                             .execute(&mut *conn).await
                             .map_err(|e| ProcessError::Retryable(format!("order_sms_settle_failed: {e}")))?;
                            Ok::<_, ProcessError>(())
                        })
                    }).await?;
                    Ok(json!({"ok": true, "sent": true, "segments": segments}))
                }
                RelayDecision::DeferRefunded => {
                    self.defer(tenant, job, attempts, probe,
                        &format!("send_failed: platform gateway failed; segments refunded, queued for automatic retry when the gateway recovers (ref={reference})"),
                        Some(result)).await
                }
                RelayDecision::SettleFailedNoRetry => {
                    self.settle(tenant, &job.log_id,
                        "UPDATE \"OrderSmsLog\" SET status='failed', attempts=$3, error=$4, \"providerResponse\"=$5::jsonb, \"failedAt\"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1::uuid AND id=$2",
                        attempts, Some(format!("send_failed: platform gateway failed and refund did not complete (ref={reference})")), Some(result)).await?;
                    Err(ProcessError::Unrecoverable("send_failed_refund_incomplete".into()))
                }
                RelayDecision::SettleFailed(reason) => {
                    self.circuit.lock().unwrap_or_else(|p| p.into_inner()).on_reachable();
                    self.settle(tenant, &job.log_id,
                        "UPDATE \"OrderSmsLog\" SET status='failed', attempts=$3, error=$4, \"providerResponse\"=$5::jsonb, \"failedAt\"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1::uuid AND id=$2",
                        attempts, Some(reason.clone()), Some(result)).await?;
                    Err(ProcessError::Unrecoverable(reason))
                }
            }
        })
    }
}

impl RelayOrderSms {
    async fn defer(
        &self,
        tenant: uuid::Uuid,
        job: &OrderSmsJob,
        attempts: i64,
        probe: bool,
        error: &str,
        resp: Option<Value>,
    ) -> Result<Value, ProcessError> {
        let (_open, retry_at) = self
            .circuit
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .on_transient_failure(now_ms(), probe);
        if attempts >= i64::from(SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS) {
            self.settle(tenant, &job.log_id,
                "UPDATE \"OrderSmsLog\" SET status='failed', attempts=$3, error=$4, \"providerResponse\"=$5::jsonb, \"failedAt\"=(now() AT TIME ZONE 'UTC') WHERE tenant_id=$1::uuid AND id=$2",
                attempts, Some(format!("{error}; transient attempt cap reached, not retried again")), resp).await?;
            return Err(ProcessError::Unrecoverable(
                "gateway_unavailable_attempt_cap".into(),
            ));
        }
        self.settle(tenant, &job.log_id,
            "UPDATE \"OrderSmsLog\" SET attempts=$3, error=$4, \"providerResponse\"=COALESCE($5::jsonb, \"providerResponse\") WHERE tenant_id=$1::uuid AND id=$2",
            attempts, Some(error.to_string()), resp).await?;
        Err(ProcessError::Retryable(format!(
            "gateway_unavailable: queued until {}",
            retry_at + sms_wake_jitter_ms(&job.log_id)
        )))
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
        "shutdown signal received, draining"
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

    // Platform pool for sweep tenant enumeration (marketing
    // sync-all, security-aggregate, metering, media recover,
    // backup reconcile). Absent env = sweeps unclaimed/named.
    let platform_db: Option<Arc<DbPool>> = match PoolConfig::from_env(DbKind::Platform) {
        Ok(cfg) => match DbPool::connect_lazy(cfg) {
            Ok(pool) => Some(Arc::new(pool)),
            Err(e) => {
                tracing::warn!(error = %e, "platform pool init failed; sweeps unclaimed");
                None
            }
        },
        Err(_) => {
            tracing::warn!(
                "PLATFORM_DATABASE_URL absent; sweep queues need it for tenant enumeration"
            );
            None
        }
    };
    let sweep = TenantSweep {
        platform: platform_db.clone(),
    };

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

    // WORKER_MODE=worker (Node compose, tenant-worker only)
    // default-enables all processor claims; WORKER_RUST_*=off
    // opts a claim back out.
    let mode = env_string("WORKER_MODE", "");
    let worker_mode = mode == "worker";
    let processors = REGISTRY.iter().filter(|q| q.has_processor).count();
    tracing::info!(
        worker_mode = %mode,
        queues = REGISTRY.len(),
        processors,
        "worker up: registry loaded, claiming processors per WORKER_MODE/WORKER_RUST_* switches"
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
    if claim_enabled("WORKER_RUST_IMPORT", "fail-loud", worker_mode) {
        processors.import_fail_loud = true;
    }
    if claim_enabled("WORKER_RUST_EMAIL", "relay", worker_mode) {
        let base = env_string("PLATFORM_API_URL", "");
        let secret = env_string("INTERNAL_SERVICE_SECRET", "");
        if !base.is_empty() && !secret.is_empty() {
            processors.email = Some(Arc::new(RelayEmail {
                base: ecomate_integrations::seams::normalize_platform_base(&base),
                secret,
                client: reqwest::Client::new(),
            }));
        } else {
            tracing::warn!(
                "email claim enabled but PLATFORM_API_URL/INTERNAL_SERVICE_SECRET missing; email not claimed"
            );
        }
    }
    if claim_enabled("WORKER_RUST_ORDER_SMS", "relay", worker_mode) {
        let base = env_string("PLATFORM_API_URL", "");
        let secret = env_string("INTERNAL_SERVICE_SECRET", "");
        if !base.is_empty() && !secret.is_empty() {
            processors.order_sms = Some(Arc::new(RelayOrderSms {
                db: Arc::clone(&db),
                base: ecomate_integrations::seams::normalize_platform_base(&base),
                secret,
                client: reqwest::Client::new(),
                circuit: Mutex::new(SmsCircuit::default()),
            }));
        } else {
            tracing::warn!(
                "order-sms claim enabled but PLATFORM_API_URL/INTERNAL_SERVICE_SECRET missing; order-sms not claimed"
            );
        }
    }
    // Store-sync claim (wave 25): opt-in WORKER_RUST_STORE_SYNC=engine
    // claims the 8 store queues (WORKER-QUEUES.md registry:
    // store-product-sync/stock-sync/order-ingest/order-push/
    // product-import/product-import-images/reconcile/maintenance)
    // and dispatches to StoreSyncEngine. Claiming steals those
    // queues from the Node worker — deliberate cutover only.
    // Provider write leg (push/stock) has no integrations trait
    // yet: engine fails those jobs retryable, never fake-success;
    // sync-all fan-out (child enqueue below), empty sweeps and
    // run finish are real. Cipher wired when APP_ENCRYPTION_KEY set.
    if claim_enabled("WORKER_RUST_STORE_SYNC", "engine", worker_mode) {
        let producer = JobProducer::from_env();
        let enqueue: ecomate_worker::runtime::EnqueueFn = Arc::new(
            move |tenant_id: String, run_id: String, store_id: String, scope: String| {
                let producer = producer.clone();
                Box::pin(async move {
                    let kind = if scope == "STOCK" {
                        "stock-sync"
                    } else {
                        "sync"
                    };
                    producer
                        .enqueue_store_sync(&tenant_id, &store_id, kind, &run_id)
                        .await
                        .map(|_| ())
                })
            },
        );
        let cipher: Option<Arc<dyn StoreCipher>> =
            match ecomate_integrations::seams::AppCipher::from_env() {
                Ok(c) => Some(Arc::new(EngineCipher(c))),
                Err(reason) => {
                    tracing::warn!(%reason, "store-sync cipher not wired; credential decrypt will fail retryable");
                    None
                }
            };
        processors.store_sync = Some(Arc::new(StoreSyncEngine {
            db: Arc::clone(&db),
            provider: Some(Arc::new(IntegrationsStoreProvider::new())),
            cipher,
            enqueue: Some(enqueue),
        }));
        tracing::info!(
            claimed = ?processors.claimed_queues(),
            "store-sync engine claimed"
        );
    }
    // Wave28 bodies: default-on in WORKER_MODE=worker, each
    // WORKER_RUST_*=off opts out. Sweep queues additionally
    // need the platform pool (tenant enumeration).
    let http = reqwest::Client::new();
    if claim_enabled("WORKER_RUST_INBOX", "send", worker_mode) {
        processors.inbox_send = Some(Arc::new(DbInboxSender {
            db: Arc::clone(&db),
            cipher: ecomate_integrations::seams::AppCipher::from_env().ok(),
            client: http.clone(),
            public_base: {
                // Attachment URLs are stored relative
                // (/api/files?key=...); the provider fetches them
                // from this public origin. MEDIA_PUBLIC_BASE_URL
                // is the same public API host the media layer
                // writes into content URLs, so it is the last
                // fallback before a named terminal failure.
                let base = env_string("PUBLIC_BASE_URL", "");
                let base = if base.is_empty() {
                    env_string("PUBLIC_API_BASE_URL", "")
                } else {
                    base
                };
                if base.is_empty() {
                    env_string("MEDIA_PUBLIC_BASE_URL", "")
                } else {
                    base
                }
            },
            sweep: sweep.clone(),
            // Settle publish + per-conversation send lock; None
            // (Redis down at boot) keeps DB-only settle + poll heal.
            events: cache.clone(),
        }));
    }
    if claim_enabled("WORKER_RUST_TRACKING", "dispatch", worker_mode) {
        processors.tracking = Some(Arc::new(DbTrackingDispatcher {
            db: Arc::clone(&db),
            client: http.clone(),
        }));
    }
    if claim_enabled("WORKER_RUST_MEDIA", "process", worker_mode) {
        processors.media = Some(Arc::new(DbMediaProcessor {
            db: Arc::clone(&db),
            sweep: sweep.clone(),
        }));
    }
    if claim_enabled("WORKER_RUST_MARKETING", "sync", worker_mode) {
        match ecomate_integrations::seams::AppCipher::from_env() {
            Ok(cipher) => {
                processors.marketing = Some(Arc::new(DbMarketingSyncer {
                    state: MarketingState {
                        db: Arc::clone(&db),
                        cipher: Some(Arc::new(AppCipherAdapter(cipher))),
                    },
                    sweep: sweep.clone(),
                }));
            }
            Err(reason) => {
                tracing::warn!(%reason, "marketing cipher absent; marketing not claimed");
            }
        }
    }
    if claim_enabled("WORKER_RUST_SETTLEMENT", "import", worker_mode) {
        processors.courier_settlement = Some(Arc::new(DbSettlementImporter {
            db: Arc::clone(&db),
            client: http.clone(),
        }));
    }
    if claim_enabled("WORKER_RUST_SECURITY_EVENTS", "record", worker_mode) {
        processors.security_events = Some(Arc::new(DbSecurityEvents {
            db: Arc::clone(&db),
        }));
    }
    if claim_enabled("WORKER_RUST_SECURITY_AGGREGATE", "recalculate", worker_mode)
        && platform_db.is_some()
    {
        processors.security_aggregate = Some(Arc::new(DbSecurityAggregate {
            db: Arc::clone(&db),
            sweep: sweep.clone(),
        }));
    }
    if claim_enabled("WORKER_RUST_METERING", "gauge", worker_mode) && platform_db.is_some() {
        processors.metering = Some(Arc::new(DbStorageGauge {
            db: Arc::clone(&db),
            sweep: sweep.clone(),
        }));
    }
    if claim_enabled("WORKER_RUST_BACKUP", "runner", worker_mode) {
        processors.backup = Some(Arc::new(DbBackup {
            db: Arc::clone(&db),
            sweep: sweep.clone(),
        }));
        processors.tenant_backup = Some(Arc::new(DbTenantBackup {
            db: Arc::clone(&db),
        }));
    }

    // Schedulers: register repeatables ONLY for claimed queues.
    if claim_enabled("WORKER_RUST_SCHEDULERS", "register", worker_mode) {
        let claimed_now = processors.claimed_queues();
        let specs: Vec<_> = ecomate_worker::runtime::node_repeatables()
            .into_iter()
            .filter(|s| claimed_now.contains(&s.queue))
            .collect();
        if !specs.is_empty() {
            match ecomate_worker::runtime::register_repeatables(&redis_url_from_env(), &specs).await
            {
                Ok(ids) => {
                    tracing::info!(schedulers = ?ids, "repeatables registered (claimed queues only)")
                }
                Err(e) => tracing::error!(error = %e, "repeatable registration failed"),
            }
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
        .with_state(state)
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::catch_panic,
        ))
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::request_log,
        ))
        .layer(axum::middleware::from_fn(
            ecomate_core::observability::correlation_id,
        ));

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
