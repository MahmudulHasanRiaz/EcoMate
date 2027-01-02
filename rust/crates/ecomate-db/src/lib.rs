//! Database foundation: one shared sqlx pool per DB role, tx-local RLS
//! context helpers mirroring Node `DatabaseService` exactly (PLAN §4).
//!
//! Node parity evidence (main `69d487c`):
//! - `apps/backend/src/database/database.service.ts` — `withTenant` sets
//!   `SELECT set_config('app.tenant_id', $1, true)` as first statement
//!   after BEGIN; `withPlatform` sets `app.context_mode='platform'` +
//!   `app.platform_purpose` with mandatory audit intent/completion;
//!   `withSystemLookup` is read-only, purpose-allowlisted, sets
//!   `app.context_mode='system-lookup'` + `app.lookup_purpose`.
//!   Normative sequence: checkout -> BEGIN [isolation] [READ ONLY] ->
//!   one set_config statement (identity GUCs + statement/lock/
//!   idle-in-transaction timeouts, all tx-local) -> work -> COMMIT/ROLLBACK.
//!   No session-level tenant state, ever (pool/PgBouncer-transaction safe).
//! - `apps/backend/src/database/database.config.ts` — tenant env names and
//!   defaults: `TENANT_DATABASE_URL` (fallback `DATABASE_URL`),
//!   `TENANT_DB_POOL_MAX`=20, `TENANT_DB_POOL_PREWARM`=4 (cap 4),
//!   `TENANT_DB_IDLE_TIMEOUT_MS`=600_000, `TENANT_DB_CONNECTION_TIMEOUT_MS`
//!   =10_000, `TENANT_DB_STATEMENT_TIMEOUT_MS`=30_000,
//!   `TENANT_DB_LOCK_TIMEOUT_MS`=5_000 (clamped below statement),
//!   `TENANT_DB_IDLE_IN_TX_TIMEOUT_MS`=60_000, session TimeZone=UTC.
//! - Platform: `PLATFORM_APP_DATABASE_URL` (empty = `PLATFORM_DATABASE_URL`),
//!   `PLATFORM_DRIZZLE_POOL_MAX`=5 (docker-compose/.env.example on main).
//! - Auth: `AUTH_DB_URL`, `AUTH_DRIZZLE_POOL_MAX`=4 clamped 1..=10
//!   (`apps/auth-service/src/database/auth-db.ts`).
//!
//! Banned tenant ids mirror Node: nil UUID and the Prisma-era fallback
//! `00000000-0000-4000-8000-000000000000` never reach a query.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Connection, Executor, PgConnection, PgPool};
use uuid::Uuid;

pub mod mint;

/// Crate name, for boot log / metrics labels.
pub const CRATE_NAME: &str = "ecomate-db";

/// Postgres `max_connections` on the current host (DEC-11).
pub const PG_MAX_CONNECTIONS: u32 = 300;
/// Hard ceiling for the sum of all app pools (DEC-11), leaving headroom
/// for admin/backup/monitoring connections.
pub const POOL_BUDGET_CEILING: u32 = 240;

const BANNED_TENANT_IDS: [Uuid; 2] = [
    Uuid::nil(),
    // 00000000-0000-4000-8000-000000000000 (Prisma-era fallback)
    Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0000),
];

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("database config error: {0}")]
    Config(String),
    #[error("database not configured: no connection URL for {0:?}")]
    NotConfigured(DbKind),
    #[error("invalid tenant id")]
    InvalidTenantId,
    #[error("banned fallback tenant id must never reach a query")]
    BannedTenantId,
    #[error("invalid system lookup purpose: {0}")]
    InvalidLookupPurpose(String),
    #[error("with_platform requires operator_id and purpose")]
    InvalidPlatformContext,
    #[error("platform audit sink is not configured (fail-closed)")]
    PlatformAuditNotConfigured,
    #[error("platform audit {phase} write failed: {message}")]
    PlatformAudit {
        phase: &'static str,
        message: String,
    },
    #[error("lock timeout must be below statement timeout")]
    TimeoutHierarchy,
    #[error(transparent)]
    Sqlx(#[from] sqlx::Error),
}

pub type DbResult<T> = Result<T, DbError>;

/// The three databases (PLAN §4). One shared pool per kind per process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DbKind {
    /// `ecomate` — tenant data, FORCE RLS.
    Tenant,
    /// `ecomate_platform` — console/billing.
    Platform,
    /// `ecomate_auth` — Better Auth.
    Auth,
}

impl DbKind {
    /// URL env names in fallback order (names only, from inventory +
    /// Node config on main). First non-empty wins.
    pub fn url_env_names(self) -> &'static [&'static str] {
        match self {
            DbKind::Tenant => &["TENANT_DATABASE_URL", "DATABASE_URL"],
            DbKind::Platform => &["PLATFORM_APP_DATABASE_URL", "PLATFORM_DATABASE_URL"],
            DbKind::Auth => &["AUTH_DB_URL", "AUTH_DATABASE_URL"],
        }
    }

    fn pool_max_env(self) -> &'static str {
        match self {
            DbKind::Tenant => "TENANT_DB_POOL_MAX",
            DbKind::Platform => "PLATFORM_DRIZZLE_POOL_MAX",
            DbKind::Auth => "AUTH_DRIZZLE_POOL_MAX",
        }
    }

    fn default_pool_max(self) -> u32 {
        match self {
            DbKind::Tenant => 20,
            DbKind::Platform => 5,
            DbKind::Auth => 4,
        }
    }

    fn application_name(self) -> &'static str {
        match self {
            DbKind::Tenant => "ecomate-rust-tenant",
            DbKind::Platform => "ecomate-rust-platform",
            DbKind::Auth => "ecomate-rust-auth",
        }
    }
}

/// Pool + timeout configuration for one DB kind. Defaults mirror Node
/// exactly; env overrides use the same names Node reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PoolConfig {
    pub kind: DbKind,
    /// Connection URL. Secret: never log this value.
    pub url: String,
    pub max_connections: u32,
    /// Connections opened at boot (tenant only in Node; cap 4).
    pub prewarm: u32,
    pub idle_timeout: Duration,
    pub acquire_timeout: Duration,
    pub statement_timeout: Duration,
    pub lock_timeout: Duration,
    pub idle_in_transaction_timeout: Duration,
}

/// Finite env number or fallback — NaN/garbage must never unbound the
/// pool (mirrors Node `envNumber` in database.config.ts).
fn env_number(env: &HashMap<String, String>, name: &str, fallback: u64, min: u64) -> u64 {
    match env.get(name) {
        Some(raw) if !raw.trim().is_empty() => match raw.trim().parse::<f64>() {
            Ok(v) if v.is_finite() => (v.floor() as i64).max(min as i64) as u64,
            _ => fallback,
        },
        _ => fallback,
    }
}

/// Fail-closed environment classification (pre-AI gate): only
/// explicit staging/dev/development/test/local are non-strict.
/// Missing or unknown DEPLOYMENT_ENV is production-strict, so a
/// forgotten env can never silently allow the owner DSN
/// fallback or a BYPASSRLS role. Compose defaults staging.
pub fn deployment_is_production_strict(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("staging" | "dev" | "development" | "test" | "local")
    )
}

impl PoolConfig {
    /// Parse from an env map (testable; `from_env` wraps process env).
    pub fn from_env_map(kind: DbKind, env: &HashMap<String, String>) -> DbResult<Self> {
        let production =
            deployment_is_production_strict(env.get("DEPLOYMENT_ENV").map(String::as_str));
        // P0 audit: production tenant pool must never fall back
        // to the owner DATABASE_URL (superuser/owner bypasses or
        // can disable RLS). Staging keeps the fallback so local
        // stacks without the app role still boot.
        let names: &[&str] = if kind == DbKind::Tenant && production {
            &["TENANT_DATABASE_URL"]
        } else {
            kind.url_env_names()
        };
        let url = names
            .iter()
            .find_map(|name| env.get(*name).filter(|v| !v.trim().is_empty()).cloned())
            .ok_or(DbError::NotConfigured(kind))?;

        let mut max_connections =
            env_number(env, kind.pool_max_env(), kind.default_pool_max() as u64, 1) as u32;
        if kind == DbKind::Auth {
            // Node auth-db.ts clamps AUTH_DRIZZLE_POOL_MAX to 1..=10.
            max_connections = max_connections.clamp(1, 10);
        }

        let statement_ms = env_number(env, "TENANT_DB_STATEMENT_TIMEOUT_MS", 30_000, 1_000);
        let lock_ms = env_number(env, "TENANT_DB_LOCK_TIMEOUT_MS", 5_000, 100)
            .min(statement_ms.saturating_sub(1));

        Ok(Self {
            kind,
            url,
            max_connections,
            prewarm: if kind == DbKind::Tenant {
                env_number(env, "TENANT_DB_POOL_PREWARM", 4, 0).min(4) as u32
            } else {
                0
            },
            idle_timeout: Duration::from_millis(env_number(
                env,
                "TENANT_DB_IDLE_TIMEOUT_MS",
                600_000,
                1_000,
            )),
            acquire_timeout: Duration::from_millis(env_number(
                env,
                "TENANT_DB_CONNECTION_TIMEOUT_MS",
                10_000,
                1_000,
            )),
            statement_timeout: Duration::from_millis(statement_ms),
            lock_timeout: Duration::from_millis(lock_ms),
            idle_in_transaction_timeout: Duration::from_millis(env_number(
                env,
                "TENANT_DB_IDLE_IN_TX_TIMEOUT_MS",
                60_000,
                1_000,
            )),
        })
    }

    pub fn from_env(kind: DbKind) -> DbResult<Self> {
        Self::from_env_map(kind, &std::env::vars().collect())
    }

    /// Sum of pool ceilings must stay within the DEC-11 budget. Checked
    /// at boot when a process holds several pools, and in tests for the
    /// default single-replica topology (20+5+4=29, well under 240;
    /// headroom is for replicas + Node coexistence during shadow).
    pub fn check_budget(configs: &[PoolConfig]) -> DbResult<()> {
        let total: u32 = configs.iter().map(|c| c.max_connections).sum();
        if total > POOL_BUDGET_CEILING {
            return Err(DbError::Config(format!(
                "pool budget exceeded: sum of max_connections {total} > ceiling {POOL_BUDGET_CEILING} (max_connections {PG_MAX_CONNECTIONS})"
            )));
        }
        Ok(())
    }
}

/// One shared pool per DB kind per process.
#[derive(Debug, Clone)]
pub struct DbPool {
    pool: PgPool,
    config: PoolConfig,
}

impl DbPool {
    /// Lazy pool: no connection at construction (Node pool is lazy too;
    /// prewarm is explicit via `prewarm()` so boot never blocks/fails
    /// on DB, mirroring Node onModuleInit non-fatal pre-warm).
    pub fn connect_lazy(config: PoolConfig) -> DbResult<Self> {
        let connect_options: PgConnectOptions = config
            .url
            .parse()
            .map_err(|e: sqlx::Error| DbError::Config(format!("invalid database URL: {e}")))?;
        let connect_options = connect_options.application_name(config.kind.application_name());
        let pool = PgPoolOptions::new()
            .max_connections(config.max_connections)
            .min_connections(0)
            .idle_timeout(config.idle_timeout)
            .acquire_timeout(config.acquire_timeout)
            // sqlx prepared-statement cache per connection; with PgBouncer
            // transaction mode this pairs with max_prepared_statements.
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    // Session TimeZone pinned UTC (Node: options '-c TimeZone=UTC').
                    // Timezone only — never tenant state at session level.
                    conn.execute("SET TIME ZONE 'UTC'").await?;
                    Ok(())
                })
            })
            .connect_lazy_with(connect_options);
        Ok(Self { pool, config })
    }

    pub fn from_env(kind: DbKind) -> DbResult<Self> {
        Self::connect_lazy(PoolConfig::from_env(kind)?)
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub fn config(&self) -> &PoolConfig {
        &self.config
    }

    /// Open `prewarm` connections (non-fatal: logs and continues, Node
    /// parity). Moves cold-connect cost off first user requests.
    /// Startup role assertion (P0 audit): tenant pool role must
    /// be NOSUPERUSER + NOBYPASSRLS. Production fails closed;
    /// staging logs loudly and continues.
    #[allow(clippy::panic)] // fail-closed boot gate, by design
    pub async fn assert_tenant_role_safe(&self) {
        if self.config.kind != DbKind::Tenant {
            return;
        }
        let row: Result<Option<(bool, bool)>, sqlx::Error> = sqlx::query_as(
            "SELECT rolsuper, rolbypassrls FROM pg_roles               WHERE rolname = current_user",
        )
        .fetch_optional(&self.pool)
        .await;
        let production =
            deployment_is_production_strict(std::env::var("DEPLOYMENT_ENV").ok().as_deref());
        match row {
            Ok(Some((false, false))) => {
                tracing::info!("tenant db role assertion ok (NOSUPERUSER NOBYPASSRLS)");
            }
            Ok(other) => {
                if production {
                    panic!(
                        "tenant db role is superuser/BYPASSRLS ({other:?});                          refusing to boot in production — set                          TENANT_DATABASE_URL to the ecomate_app role"
                    );
                }
                tracing::warn!(
                    role = ?other,
                    "tenant db role can bypass RLS (staging only)"
                );
            }
            Err(e) => {
                if production {
                    panic!("tenant db role assertion query failed: {e}");
                }
                tracing::warn!(error = %e, "tenant db role assertion skipped");
            }
        }
    }

    pub async fn prewarm(&self) {
        // Role assertion is a fatal boot gate in main (awaited
        // before listener), not here in the spawned prewarm.
        let mut held = Vec::new();
        for _ in 0..self.config.prewarm.min(self.config.max_connections) {
            match self.pool.acquire().await {
                Ok(conn) => held.push(conn),
                Err(e) => {
                    tracing::warn!(kind = ?self.config.kind, error = %e, "db prewarm failed (non-fatal)");
                    break;
                }
            }
        }
        tracing::info!(
            kind = ?self.config.kind,
            warmed = held.len(),
            max = self.config.max_connections,
            "db pool prewarmed"
        );
    }

    /// Connectivity probe for readiness. Fails when unreachable —
    /// readiness must fail, never fall back (Node `ping()` parity).
    pub async fn ping(&self) -> DbResult<()> {
        let mut conn = self.pool.acquire().await?;
        sqlx::query_scalar::<_, i32>("SELECT 1")
            .fetch_one(&mut *conn)
            .await?;
        Ok(())
    }

    /// Pool saturation snapshot for metrics (Node `poolStats` parity).
    pub fn stats(&self) -> PoolStats {
        PoolStats {
            total: self.pool.size(),
            idle: self.pool.num_idle() as u32,
            max: self.config.max_connections,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PoolStats {
    pub total: u32,
    pub idle: u32,
    pub max: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AccessMode {
    #[default]
    ReadWrite,
    ReadOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum IsolationLevel {
    #[default]
    ReadCommitted,
    RepeatableRead,
    Serializable,
}

impl IsolationLevel {
    fn sql(self) -> &'static str {
        match self {
            IsolationLevel::ReadCommitted => "READ COMMITTED",
            IsolationLevel::RepeatableRead => "REPEATABLE READ",
            IsolationLevel::Serializable => "SERIALIZABLE",
        }
    }
}

/// Boxed tx closure future. Callers write
/// `|conn| Box::pin(async move { ... })` — the HRTB shape that lets
/// the closure borrow the connection for exactly the tx duration.
pub type TxFuture<'c, T, E> = Pin<Box<dyn Future<Output = Result<T, E>> + Send + 'c>>;

#[derive(Debug, Clone, Copy, Default)]
pub struct TxOptions {
    pub access_mode: AccessMode,
    pub isolation: IsolationLevel,
    pub statement_timeout: Option<Duration>,
    pub lock_timeout: Option<Duration>,
}

/// Reject nil/fallback tenant ids before any pool checkout (Node parity).
pub fn validate_tenant_id(tenant_id: Uuid) -> DbResult<Uuid> {
    if BANNED_TENANT_IDS.contains(&tenant_id) {
        return Err(DbError::BannedTenantId);
    }
    Ok(tenant_id)
}

/// Parse + validate a tenant id string (Node UUID regex + banned set).
pub fn parse_tenant_id(raw: &str) -> DbResult<Uuid> {
    let id = Uuid::parse_str(raw.trim()).map_err(|_| DbError::InvalidTenantId)?;
    validate_tenant_id(id)
}

/// Allowlisted pre-tenant resolution purposes (Node `SYSTEM_LOOKUP_PURPOSES`
/// in database.types.ts, main 69d487c). No tenant GUC is set for these —
/// tenant tables stay fail-closed under RLS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SystemLookupPurpose {
    DomainResolution,
    WebhookTenantResolution,
    SessionTenantClaim,
    TenantStatusCheck,
    HealthCheck,
    RestoreProbe,
    RlsCoverage,
}

impl SystemLookupPurpose {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DomainResolution => "domain-resolution",
            Self::WebhookTenantResolution => "webhook-tenant-resolution",
            Self::SessionTenantClaim => "session-tenant-claim",
            Self::TenantStatusCheck => "tenant-status-check",
            Self::HealthCheck => "health-check",
            Self::RestoreProbe => "restore-probe",
            Self::RlsCoverage => "rls-coverage",
        }
    }

    pub fn parse(raw: &str) -> DbResult<Self> {
        Ok(match raw {
            "domain-resolution" => Self::DomainResolution,
            "webhook-tenant-resolution" => Self::WebhookTenantResolution,
            "session-tenant-claim" => Self::SessionTenantClaim,
            "tenant-status-check" => Self::TenantStatusCheck,
            "health-check" => Self::HealthCheck,
            "restore-probe" => Self::RestoreProbe,
            "rls-coverage" => Self::RlsCoverage,
            other => return Err(DbError::InvalidLookupPurpose(other.to_string())),
        })
    }
}

/// One set_config statement: identity GUCs + timeouts, all tx-local
/// (`is_local=true`), values parameter-bound, names internal constants.
/// Mirrors Node `#gucStatement` shape exactly.
fn guc_statement(
    identity: &[(&str, String)],
    cfg: &PoolConfig,
    opts: &TxOptions,
) -> DbResult<(String, Vec<String>)> {
    let statement = opts.statement_timeout.unwrap_or(cfg.statement_timeout);
    let lock = opts.lock_timeout.unwrap_or(cfg.lock_timeout);
    if lock >= statement {
        return Err(DbError::TimeoutHierarchy);
    }
    let mut gucs: Vec<(&str, String)> = identity.to_vec();
    gucs.push(("statement_timeout", format!("{}ms", statement.as_millis())));
    gucs.push(("lock_timeout", format!("{}ms", lock.as_millis())));
    gucs.push((
        "idle_in_transaction_session_timeout",
        format!("{}ms", cfg.idle_in_transaction_timeout.as_millis()),
    ));
    let text = format!(
        "SELECT {}",
        gucs.iter()
            .enumerate()
            .map(|(i, (name, _))| format!("set_config('{name}', ${}, true)", i + 1))
            .collect::<Vec<_>>()
            .join(", ")
    );
    Ok((text, gucs.into_iter().map(|(_, v)| v).collect()))
}

async fn run_tx<T, E, F>(
    db: &DbPool,
    identity: &[(&str, String)],
    opts: TxOptions,
    f: F,
) -> Result<T, E>
where
    E: From<DbError>,
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, E>,
{
    run_tx_hook(db, identity, opts, f, |_conn| Box::pin(async { Ok(()) })).await
}

/// `run_tx` plus an in-transaction hook run after `f` succeeds,
/// before COMMIT: hook failure rolls the whole tx back. This is
/// the only sound same-tx audit seam — composing two HRTB tx
/// closures from outside forces `'static` on every caller.
async fn run_tx_hook<T, E, F, H>(
    db: &DbPool,
    identity: &[(&str, String)],
    opts: TxOptions,
    f: F,
    hook: H,
) -> Result<T, E>
where
    E: From<DbError>,
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, E>,
    H: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, (), E>,
{
    let (guc_text, guc_values) = guc_statement(identity, &db.config, &opts)?;
    let mut conn = db.pool.acquire().await.map_err(DbError::from)?;
    let begin = format!(
        "BEGIN ISOLATION LEVEL {}{}",
        opts.isolation.sql(),
        if opts.access_mode == AccessMode::ReadOnly {
            " READ ONLY"
        } else {
            ""
        }
    );
    // sqlx Transaction, never a bare execute("BEGIN"): only the
    // Transaction guard tracks transaction depth, so only it queues
    // a ROLLBACK when this future is dropped/cancelled mid-tx (perf
    // timeout, client disconnect, panic) — including cancellation
    // during BEGIN itself. A manual BEGIN returned to the pool with
    // the tx still open: the next checkout inherited the stale
    // app.tenant_id GUC and the cancelled request's uncommitted
    // writes, which its COMMIT would persist.
    let mut tx = conn
        .begin_with(sqlx::AssertSqlSafe(begin.as_str()))
        .await
        .map_err(DbError::from)?;
    // First statement after BEGIN: tx-local GUCs (RLS identity + timeouts).
    let mut q = sqlx::query(sqlx::AssertSqlSafe(guc_text.as_str()));
    for v in &guc_values {
        q = q.bind(v);
    }
    if let Err(e) = q.execute(&mut *tx).await {
        let _ = tx.rollback().await;
        return Err(E::from(DbError::from(e)));
    }
    let outcome = match f(&mut tx).await {
        Ok(value) => hook(&mut tx).await.map(|()| value),
        Err(e) => Err(e),
    };
    match outcome {
        Ok(value) => {
            tx.commit().await.map_err(DbError::from)?;
            Ok(value)
        }
        Err(e) => {
            if let Err(rb) = tx.rollback().await {
                tracing::error!(error = %rb, "rollback failed after tx error");
            }
            Err(e)
        }
    }
}

/// Tenant-scoped transaction. `tenant_id` must come from a validated
/// context (session claim / domain resolution / job re-validation);
/// banned ids throw before checkout. Nested-context reuse is a caller
/// concern in Rust (pass the `&mut PgConnection` down explicitly —
/// no AsyncLocalStorage equivalent, by design).
pub async fn with_tenant<T, E, F>(
    db: &DbPool,
    tenant_id: Uuid,
    opts: TxOptions,
    f: F,
) -> Result<T, E>
where
    E: From<DbError>,
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, E>,
{
    validate_tenant_id(tenant_id)?;
    run_tx(db, &[("app.tenant_id", tenant_id.to_string())], opts, f).await
}

/// Platform audit phases (Node: intent before, completion after
/// COMMIT/ROLLBACK; completion failure surfaces, never swallowed).
/// Carries operator + purpose so the sink can write a durable
/// AuditLog row — without them the sink could only log, and the
/// console Audit page went stale while billing mutated
/// (cycle-11 root).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuditPhase {
    Intent {
        operator_id: String,
        purpose: String,
        read_only: bool,
    },
    Completion {
        success: bool,
        operator_id: String,
        purpose: String,
        read_only: bool,
    },
}

#[derive(Debug, Clone)]
pub struct PlatformMeta {
    pub operator_id: String,
    pub purpose: String,
    /// `read` (default, READ ONLY tx) or write operation class.
    pub read_only: bool,
    pub opts: TxOptions,
}

/// Operator/platform cross-tenant work. Mandatory audit sink —
/// `None` is fail-closed (`PlatformAuditNotConfigured`), Node parity.
/// No `app.tenant_id` is set: tenant tables stay fail-closed under RLS.
pub async fn with_platform<T, E, F, A, AFut>(
    db: &DbPool,
    meta: PlatformMeta,
    audit: Option<A>,
    f: F,
) -> Result<T, E>
where
    E: From<DbError>,
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, E>,
    A: Fn(AuditPhase) -> AFut,
    AFut: Future<Output = Result<(), String>>,
{
    with_platform_hook(db, meta, audit, |_conn| Box::pin(async { Ok(()) }), f).await
}

/// `with_platform` plus a same-tx hook (audit row insert) run
/// after `f` succeeds and before COMMIT; hook failure rolls
/// back the mutation too — no committed-but-unaudited writes.
pub async fn with_platform_hook<T, E, F, A, AFut, H>(
    db: &DbPool,
    meta: PlatformMeta,
    audit: Option<A>,
    hook: H,
    f: F,
) -> Result<T, E>
where
    E: From<DbError>,
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, E>,
    A: Fn(AuditPhase) -> AFut,
    AFut: Future<Output = Result<(), String>>,
    H: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, (), E>,
{
    if meta.operator_id.trim().is_empty() || meta.purpose.trim().is_empty() {
        return Err(E::from(DbError::InvalidPlatformContext));
    }
    let audit = match audit {
        Some(a) => a,
        None => return Err(E::from(DbError::PlatformAuditNotConfigured)),
    };
    audit(AuditPhase::Intent {
        operator_id: meta.operator_id.clone(),
        purpose: meta.purpose.clone(),
        read_only: meta.read_only,
    })
    .await
    .map_err(|message| {
        E::from(DbError::PlatformAudit {
            phase: "intent",
            message,
        })
    })?;
    let mut opts = meta.opts;
    opts.access_mode = if meta.read_only {
        AccessMode::ReadOnly
    } else {
        AccessMode::ReadWrite
    };
    let result = run_tx_hook(
        db,
        &[
            ("app.context_mode", "platform".to_string()),
            ("app.platform_purpose", meta.purpose.clone()),
        ],
        opts,
        f,
        hook,
    )
    .await;
    // Data may already be committed; surface completion failure loudly.
    audit(AuditPhase::Completion {
        success: result.is_ok(),
        operator_id: meta.operator_id.clone(),
        purpose: meta.purpose.clone(),
        read_only: meta.read_only,
    })
    .await
    .map_err(|message| {
        E::from(DbError::PlatformAudit {
            phase: "completion",
            message,
        })
    })?;
    result
}

/// Pre-tenant resolution only. Always READ ONLY; purpose allowlisted.
/// Unresolved tenant means the caller rejects — never a default tenant.
pub async fn with_system<T, E, F>(db: &DbPool, purpose: SystemLookupPurpose, f: F) -> Result<T, E>
where
    E: From<DbError>,
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, E>,
{
    run_tx(
        db,
        &[
            ("app.context_mode", "system-lookup".to_string()),
            ("app.lookup_purpose", purpose.as_str().to_string()),
        ],
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..TxOptions::default()
        },
        f,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn tenant_defaults_mirror_node() -> DbResult<()> {
        let cfg = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[("TENANT_DATABASE_URL", "postgres://u:p@h/ecomate")]),
        )?;
        assert_eq!(cfg.max_connections, 20);
        assert_eq!(cfg.prewarm, 4);
        assert_eq!(cfg.idle_timeout, Duration::from_millis(600_000));
        assert_eq!(cfg.acquire_timeout, Duration::from_millis(10_000));
        assert_eq!(cfg.statement_timeout, Duration::from_millis(30_000));
        assert_eq!(cfg.lock_timeout, Duration::from_millis(5_000));
        assert_eq!(
            cfg.idle_in_transaction_timeout,
            Duration::from_millis(60_000)
        );
        Ok(())
    }

    #[test]
    fn url_fallback_chains() -> DbResult<()> {
        let t = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[
                ("DEPLOYMENT_ENV", "staging"),
                ("DATABASE_URL", "postgres://u:p@h/ecomate"),
            ]),
        )?;
        assert!(t.url.ends_with("/ecomate"));
        // Empty PLATFORM_APP_DATABASE_URL falls through (Node D6 rule).
        let p = PoolConfig::from_env_map(
            DbKind::Platform,
            &env(&[
                ("PLATFORM_APP_DATABASE_URL", ""),
                ("PLATFORM_DATABASE_URL", "postgres://u:p@h/ecomate_platform"),
            ]),
        )?;
        assert!(p.url.ends_with("/ecomate_platform"));
        assert_eq!(p.max_connections, 5);
        let a = PoolConfig::from_env_map(
            DbKind::Auth,
            &env(&[("AUTH_DB_URL", "postgres://u:p@h/ecomate_auth")]),
        )?;
        assert_eq!(a.max_connections, 4);
        Ok(())
    }

    #[test]
    fn production_tenant_pool_rejects_owner_fallback() -> DbResult<()> {
        let r = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[
                ("DEPLOYMENT_ENV", "production"),
                ("DATABASE_URL", "postgres://owner:p@h/ecomate"),
            ]),
        );
        assert!(matches!(r, Err(DbError::NotConfigured(DbKind::Tenant))));
        let ok = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[
                ("DEPLOYMENT_ENV", "production"),
                ("DATABASE_URL", "postgres://owner:p@h/ecomate"),
                ("TENANT_DATABASE_URL", "postgres://ecomate_app:p@h/ecomate"),
            ]),
        )?;
        assert!(ok.url.contains("ecomate_app"));
        Ok(())
    }

    #[test]
    fn unknown_deployment_env_fails_closed() {
        // Missing/unknown DEPLOYMENT_ENV must be production-strict:
        // owner DATABASE_URL fallback is refused, never assumed staging.
        for envv in [None, Some("prod"), Some("banana")] {
            let mut pairs = vec![("DATABASE_URL", "postgres://owner:p@h/ecomate")];
            if let Some(v) = envv {
                pairs.push(("DEPLOYMENT_ENV", v));
            }
            let r = PoolConfig::from_env_map(DbKind::Tenant, &env(&pairs));
            assert!(
                matches!(r, Err(DbError::NotConfigured(DbKind::Tenant))),
                "{envv:?}"
            );
        }
    }

    #[test]
    fn missing_url_is_not_configured() {
        let r = PoolConfig::from_env_map(DbKind::Tenant, &env(&[]));
        assert!(matches!(r, Err(DbError::NotConfigured(DbKind::Tenant))));
    }

    #[test]
    fn garbage_numbers_fall_back_never_unbound() -> DbResult<()> {
        let cfg = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[
                ("TENANT_DATABASE_URL", "postgres://u:p@h/ecomate"),
                ("TENANT_DB_POOL_MAX", "banana"),
                ("TENANT_DB_STATEMENT_TIMEOUT_MS", "NaN"),
            ]),
        )?;
        assert_eq!(cfg.max_connections, 20);
        assert_eq!(cfg.statement_timeout, Duration::from_millis(30_000));
        Ok(())
    }

    #[test]
    fn lock_timeout_clamped_below_statement() -> DbResult<()> {
        let cfg = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[
                ("TENANT_DATABASE_URL", "postgres://u:p@h/ecomate"),
                ("TENANT_DB_STATEMENT_TIMEOUT_MS", "2000"),
                ("TENANT_DB_LOCK_TIMEOUT_MS", "9000"),
            ]),
        )?;
        assert_eq!(cfg.lock_timeout, Duration::from_millis(1_999));
        Ok(())
    }

    #[test]
    fn auth_pool_clamped_1_to_10() -> DbResult<()> {
        let cfg = PoolConfig::from_env_map(
            DbKind::Auth,
            &env(&[
                ("AUTH_DB_URL", "postgres://u:p@h/ecomate_auth"),
                ("AUTH_DRIZZLE_POOL_MAX", "99"),
            ]),
        )?;
        assert_eq!(cfg.max_connections, 10);
        Ok(())
    }

    #[test]
    fn default_topology_within_budget() -> DbResult<()> {
        let cfgs = vec![
            PoolConfig::from_env_map(
                DbKind::Tenant,
                &env(&[("TENANT_DATABASE_URL", "postgres://u:p@h/ecomate")]),
            )?,
            PoolConfig::from_env_map(
                DbKind::Platform,
                &env(&[("PLATFORM_DATABASE_URL", "postgres://u:p@h/ecomate_platform")]),
            )?,
            PoolConfig::from_env_map(
                DbKind::Auth,
                &env(&[("AUTH_DB_URL", "postgres://u:p@h/ecomate_auth")]),
            )?,
        ];
        assert_eq!(
            cfgs.iter().map(|c| c.max_connections).sum::<u32>(),
            29,
            "20 tenant + 5 platform + 4 auth"
        );
        PoolConfig::check_budget(&cfgs)
    }

    #[test]
    fn banned_tenant_ids_rejected() {
        assert!(matches!(
            parse_tenant_id("00000000-0000-0000-0000-000000000000"),
            Err(DbError::BannedTenantId)
        ));
        assert!(matches!(
            parse_tenant_id("00000000-0000-4000-8000-000000000000"),
            Err(DbError::BannedTenantId)
        ));
        assert!(matches!(
            parse_tenant_id("not-a-uuid"),
            Err(DbError::InvalidTenantId)
        ));
        assert!(parse_tenant_id("11111111-1111-4111-8111-111111111111").is_ok());
    }

    #[test]
    fn lookup_purposes_allowlisted() {
        for raw in [
            "domain-resolution",
            "webhook-tenant-resolution",
            "session-tenant-claim",
            "tenant-status-check",
            "health-check",
            "restore-probe",
            "rls-coverage",
        ] {
            assert!(SystemLookupPurpose::parse(raw).is_ok(), "{raw}");
        }
        assert!(matches!(
            SystemLookupPurpose::parse("anything-else"),
            Err(DbError::InvalidLookupPurpose(_))
        ));
    }

    #[test]
    fn guc_statement_shape_mirrors_node() -> DbResult<()> {
        let cfg = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[("TENANT_DATABASE_URL", "postgres://u:p@h/ecomate")]),
        )?;
        let (text, values) = guc_statement(
            &[(
                "app.tenant_id",
                "11111111-1111-4111-8111-111111111111".into(),
            )],
            &cfg,
            &TxOptions::default(),
        )?;
        assert_eq!(
            text,
            "SELECT set_config('app.tenant_id', $1, true), \
             set_config('statement_timeout', $2, true), \
             set_config('lock_timeout', $3, true), \
             set_config('idle_in_transaction_session_timeout', $4, true)"
        );
        assert_eq!(values[1], "30000ms");
        assert_eq!(values[2], "5000ms");
        assert_eq!(values[3], "60000ms");
        Ok(())
    }

    #[test]
    fn timeout_hierarchy_enforced_in_tx_options() -> DbResult<()> {
        let cfg = PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[("TENANT_DATABASE_URL", "postgres://u:p@h/ecomate")]),
        )?;
        let opts = TxOptions {
            statement_timeout: Some(Duration::from_millis(1_000)),
            lock_timeout: Some(Duration::from_millis(1_000)),
            ..TxOptions::default()
        };
        assert!(matches!(
            guc_statement(&[], &cfg, &opts),
            Err(DbError::TimeoutHierarchy)
        ));
        Ok(())
    }

    // ---- Isolation invariants (proof lane 2) ----

    fn tenant_cfg() -> DbResult<PoolConfig> {
        PoolConfig::from_env_map(
            DbKind::Tenant,
            &env(&[("TENANT_DATABASE_URL", "postgres://u:p@h/ecomate")]),
        )
    }

    /// Lazy pool pointing nowhere: any checkout attempt would surface
    /// as a Sqlx/acquire error, so a fast typed error proves the
    /// rejection happened before checkout.
    fn unreachable_pool() -> DbResult<DbPool> {
        DbPool::connect_lazy(PoolConfig {
            kind: DbKind::Tenant,
            url: "postgres://u:p@127.0.0.1:1/ecomate".to_string(),
            max_connections: 1,
            prewarm: 0,
            idle_timeout: Duration::from_millis(1_000),
            acquire_timeout: Duration::from_millis(200),
            statement_timeout: Duration::from_millis(30_000),
            lock_timeout: Duration::from_millis(5_000),
            idle_in_transaction_timeout: Duration::from_millis(60_000),
        })
    }

    #[test]
    fn platform_and_system_gucs_never_set_tenant_id() -> DbResult<()> {
        let cfg = tenant_cfg()?;
        // Identity slices exactly as with_platform / with_system build
        // them: tenant tables must stay fail-closed (no app.tenant_id).
        for identity in [
            vec![
                ("app.context_mode", "platform".to_string()),
                ("app.platform_purpose", "audit".to_string()),
            ],
            vec![
                ("app.context_mode", "system-lookup".to_string()),
                ("app.lookup_purpose", "domain-resolution".to_string()),
            ],
        ] {
            let (text, values) = guc_statement(&identity, &cfg, &TxOptions::default())?;
            assert!(!text.contains("app.tenant_id"), "{text}");
            assert!(
                text.contains("set_config('app.context_mode', $1, true)"),
                "{text}"
            );
            // Every GUC tx-local: no session-level state can leak
            // across pool checkouts.
            assert_eq!(text.matches(", true)").count(), values.len(), "{text}");
            assert!(!text.contains(", false)"), "{text}");
        }
        Ok(())
    }

    #[test]
    fn tenant_guc_sets_only_tenant_identity() -> DbResult<()> {
        let cfg = tenant_cfg()?;
        let (text, values) = guc_statement(
            &[(
                "app.tenant_id",
                "11111111-1111-4111-8111-111111111111".into(),
            )],
            &cfg,
            &TxOptions::default(),
        )?;
        assert!(!text.contains("app.context_mode"), "{text}");
        assert_eq!(values[0], "11111111-1111-4111-8111-111111111111");
        assert_eq!(text.matches(", true)").count(), values.len(), "{text}");
        Ok(())
    }

    #[test]
    fn banned_tenant_id_variants_rejected() {
        // Uppercase / whitespace spellings must not slip the ban.
        assert!(matches!(
            parse_tenant_id(" 00000000-0000-4000-8000-000000000000 "),
            Err(DbError::BannedTenantId)
        ));
        assert!(matches!(
            validate_tenant_id(Uuid::nil()),
            Err(DbError::BannedTenantId)
        ));
    }

    #[tokio::test]
    async fn with_tenant_banned_id_rejected_before_checkout() -> DbResult<()> {
        let db = unreachable_pool()?;
        let result = with_tenant(&db, Uuid::nil(), TxOptions::default(), |_conn| {
            Box::pin(async { Ok::<(), DbError>(()) })
        })
        .await;
        assert!(matches!(result, Err(DbError::BannedTenantId)), "{result:?}");
        Ok(())
    }

    #[tokio::test]
    async fn with_platform_without_audit_sink_fails_closed() -> DbResult<()> {
        let db = unreachable_pool()?;
        let meta = PlatformMeta {
            operator_id: "op-1".to_string(),
            purpose: "audit".to_string(),
            read_only: true,
            opts: TxOptions::default(),
        };
        let result = with_platform(
            &db,
            meta,
            None::<fn(AuditPhase) -> std::future::Ready<Result<(), String>>>,
            |_conn| Box::pin(async { Ok::<(), DbError>(()) }),
        )
        .await;
        assert!(
            matches!(result, Err(DbError::PlatformAuditNotConfigured)),
            "{result:?}"
        );
        Ok(())
    }

    #[tokio::test]
    async fn with_platform_blank_identity_rejected_before_audit_intent() -> DbResult<()> {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        let db = unreachable_pool()?;
        for (operator_id, purpose) in [("", "audit"), ("op-1", "  ")] {
            let intent_called = Arc::new(AtomicBool::new(false));
            let flag = Arc::clone(&intent_called);
            let meta = PlatformMeta {
                operator_id: operator_id.to_string(),
                purpose: purpose.to_string(),
                read_only: true,
                opts: TxOptions::default(),
            };
            let result = with_platform(
                &db,
                meta,
                Some(move |_phase: AuditPhase| {
                    flag.store(true, Ordering::SeqCst);
                    async { Ok::<(), String>(()) }
                }),
                |_conn| Box::pin(async { Ok::<(), DbError>(()) }),
            )
            .await;
            assert!(
                matches!(result, Err(DbError::InvalidPlatformContext)),
                "{result:?}"
            );
            assert!(!intent_called.load(Ordering::SeqCst));
        }
        Ok(())
    }

    #[tokio::test]
    async fn with_platform_audit_intent_failure_never_runs_work() -> DbResult<()> {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        let db = unreachable_pool()?;
        let work_ran = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&work_ran);
        let meta = PlatformMeta {
            operator_id: "op-1".to_string(),
            purpose: "audit".to_string(),
            read_only: false,
            opts: TxOptions::default(),
        };
        let result = with_platform(
            &db,
            meta,
            Some(|_phase: AuditPhase| async { Err::<(), String>("sink down".to_string()) }),
            move |_conn| {
                flag.store(true, Ordering::SeqCst);
                Box::pin(async { Ok::<(), DbError>(()) })
            },
        )
        .await;
        assert!(
            matches!(
                result,
                Err(DbError::PlatformAudit {
                    phase: "intent",
                    ..
                })
            ),
            "{result:?}"
        );
        assert!(!work_ran.load(Ordering::SeqCst));
        Ok(())
    }
}
