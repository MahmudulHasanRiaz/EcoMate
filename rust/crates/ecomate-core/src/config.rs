//! Env config parity (PLAN section 9): same env var names/defaults as Node,
//! fail-closed on missing required values. Env name inventory below is code-referenced names from Batch 0 lane A
//! (inventory/env-vars.csv, main 69d487c): tenant 107, saas 88, auth 16.
//! Names only — values/secrets never in code, logs, or git.

use std::net::SocketAddr;

use crate::error::CoreError;

/// Bind address from the service's Node env var (tenant/worker `PORT`
/// default 4000, saas `PLATFORM_PORT` default 4100, auth `AUTH_PORT`
/// default 4200 — verified against main 69d487c, 2026-12-22).
pub fn bind_addr(env_name: &str, default_port: u16) -> Result<SocketAddr, CoreError> {
    let port = match std::env::var(env_name) {
        Ok(raw) => raw
            .parse::<u16>()
            .map_err(|_| CoreError::Config(format!("{env_name} is not a valid port: {raw:?}")))?,
        Err(std::env::VarError::NotPresent) => default_port,
        Err(e) => return Err(CoreError::Config(format!("{env_name} unreadable: {e}"))),
    };
    Ok(SocketAddr::from(([0, 0, 0, 0], port)))
}

/// Required env var, fail-closed (DEFAULT_TENANT_ID lesson, PLAN section 9).
pub fn required_env(name: &str) -> Result<String, CoreError> {
    match std::env::var(name) {
        Ok(v) if !v.trim().is_empty() => Ok(v),
        _ => Err(CoreError::Config(format!(
            "required env var {name} is missing or empty"
        ))),
    }
}

/// Which Node service this binary replaces; drives env-name inventory,
/// port env/default, and log `service` field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Service {
    TenantApi,
    Worker,
    SaasApi,
    Auth,
}

impl Service {
    pub fn name(self) -> &'static str {
        match self {
            Service::TenantApi => "tenant-api",
            Service::Worker => "worker",
            Service::SaasApi => "saas-api",
            Service::Auth => "auth",
        }
    }
    /// (env var, default) verified against main 69d487c main.ts files.
    pub fn port_env(self) -> (&'static str, u16) {
        match self {
            Service::TenantApi | Service::Worker => ("PORT", 4000),
            Service::SaasApi => ("PLATFORM_PORT", 4100),
            Service::Auth => ("AUTH_PORT", 4200),
        }
    }
    pub fn bind_addr(self) -> Result<SocketAddr, CoreError> {
        let (env, default) = self.port_env();
        bind_addr(env, default)
    }
    /// Code-referenced env names for this service (inventory parity).
    /// Worker shares the tenant-api compose anchor in Node, hence same set.
    pub fn known_env_names(self) -> &'static [&'static str] {
        match self {
            Service::TenantApi | Service::Worker => TENANT_API_ENV_NAMES,
            Service::SaasApi => SAAS_API_ENV_NAMES,
            Service::Auth => AUTH_ENV_NAMES,
        }
    }
}

pub fn env_string(name: &str, default: &str) -> String {
    match std::env::var(name) {
        Ok(v) if !v.trim().is_empty() => v,
        _ => default.to_string(),
    }
}

/// Boolean env. Node code checks variously `=== 'true'`, truthiness, etc.;
/// per-flag parity is pinned when each flag ports. This accepts the common
/// spellings and errors on anything else instead of guessing.
pub fn env_bool(name: &str, default: bool) -> Result<bool, CoreError> {
    match std::env::var(name) {
        Err(std::env::VarError::NotPresent) => Ok(default),
        Ok(v) => match v.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => Ok(true),
            "false" | "0" | "no" | "off" | "" => Ok(false),
            other => Err(CoreError::Config(format!(
                "{name} is not a boolean: {other:?}"
            ))),
        },
        Err(e) => Err(CoreError::Config(format!("{name} unreadable: {e}"))),
    }
}

pub fn env_u64(name: &str, default: u64) -> Result<u64, CoreError> {
    match std::env::var(name) {
        Err(std::env::VarError::NotPresent) => Ok(default),
        Ok(v) => v
            .trim()
            .parse::<u64>()
            .map_err(|_| CoreError::Config(format!("{name} is not an unsigned integer: {v:?}"))),
        Err(e) => Err(CoreError::Config(format!("{name} unreadable: {e}"))),
    }
}

/// Fail closed at boot if any of `names` is missing/empty. Callers pass the
/// exact required set for their service (never a guessed superset).
pub fn require_envs(names: &[&str]) -> Result<(), CoreError> {
    let missing: Vec<&str> = names
        .iter()
        .copied()
        .filter(|n| required_env(n).is_err())
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(CoreError::Config(format!(
            "missing required env vars: {}",
            missing.join(", ")
        )))
    }
}

pub const TENANT_API_ENV_NAMES: &[&str] = &[
    "ADMIN_EMAIL",
    "ALERT_SMTP_FROM",
    "ALERT_SMTP_HOST",
    "ALERT_SMTP_PASS",
    "ALERT_SMTP_PORT",
    "ALERT_SMTP_SECURE",
    "ALERT_SMTP_USER",
    "ALLOW_E2E_INVENTORY",
    "ALLOW_E2E_INVENTORY_TEST",
    "ALLOW_E2E_INVENTORY_TEST_ON_ANY_DB",
    "ALLOW_SCALE_SEED",
    "ANALYTICS_COMPUTE_NATIVE_PATH",
    "ANALYTICS_ROLLUP_REFRESH_ENABLED",
    "APP_DATA_DIR",
    "APP_ENCRYPTION_KEY",
    "APP_URL",
    "AUTH_DATABASE_URL",
    "AUTH_INTERNAL_URL",
    "AUTH_PUBLIC_URL",
    "AUTH_SERVICE_URL",
    "BACKUP_ALLOW_EMPTY_LEGACY_TAR",
    "BACKUP_ARCHIVE_TIMEOUT",
    "BACKUP_DOWNLOAD_SECRET",
    "BACKUP_DOWNLOAD_TTL_MS",
    "BACKUP_DUMP_SPACE_FACTOR",
    "BACKUP_DUMP_TIMEOUT",
    "BACKUP_MAX_ARCHIVE_ENTRIES",
    "BACKUP_MAX_DECOMPRESSION_RATIO",
    "BACKUP_MAX_RESTORE_BYTES",
    "BACKUP_MIN_DUMP_FREE_BYTES",
    "BACKUP_ORPHAN_GRACE_MS",
    "BACKUP_QUEUE_DRAIN_TIMEOUT",
    "BACKUP_R2_ACCESS_KEY",
    "BACKUP_R2_BUCKET",
    "BACKUP_R2_ENDPOINT",
    "BACKUP_R2_SECRET_KEY",
    "BACKUP_RESTORE_DATABASE_URL",
    "BACKUP_RESTORE_TIMEOUT",
    "BACKUP_STORAGE_DIR",
    "BACKUP_WORK_DIR",
    "BACKUP_WRITE_DRAIN_TIMEOUT",
    "BETTER_AUTH_URL",
    "BULL_BOARD_ENABLED",
    "CACHE_MEMORY_MAX_BYTES",
    "CLIENT_DOMAIN",
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ZONE_ID",
    "CORS_ORIGIN",
    "COURIER_PARSE_NATIVE_PATH",
    "CSP_CONNECT_SRC",
    "DATABASE_URL",
    "DEFAULT_TENANT_ID",
    "DEFAULT_TENANT_SLUG",
    "DEPLOYMENT_ENV",
    "ECOMATE_IMAGE_SHA",
    "ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER",
    "ECOMATE_MIGRATE_AUTO",
    "ECOMATE_MIGRATE_CONNECT_TIMEOUT_MS",
    "ECOMATE_MIGRATE_LOCK_TIMEOUT_MS",
    "ECOMATE_MIGRATE_PROD_APPROVED",
    "ECOMATE_MIGRATE_STATEMENT_TIMEOUT_MS",
    "ECOMATE_MIGRATE_STRICT_PRISMA_CHECKSUM",
    "ENCRYPTION_KEY",
    "FFMPEG_PATH",
    "FFPROBE_PATH",
    "FILE_COMPUTE_NATIVE_PATH",
    "GOLDEN_ALLOW_DATABASE_URL",
    "GOLDEN_DATABASE_URL",
    "GOLDEN_PG_BIN_DIR",
    "INBOX_EVENTS_CONSUMER_ENABLED",
    "INTERNAL_SERVICE_SECRET",
    "INTERNAL_SHARED_SECRET",
    "JWT_REFRESH_SECRET",
    "JWT_SECRET",
    "LD_LIBRARY_PATH",
    "LICENSE_DATA_DIR",
    "LICENSE_ENCRYPTION_KEY",
    "LOG_LEVEL",
    "MEDIA_BACKFILL_ON_BOOT",
    "MEDIA_COMPUTE_NATIVE_PATH",
    "META_ACCESS_TOKEN",
    "META_PIXEL_ID",
    "NODE_ENV",
    "OAUTH_STATE_SECRET",
    "OPS_ALERT_EMAIL",
    "OPS_ALERT_MIN_INTERVAL_MS",
    "PLATFORM_API_URL",
    "PLATFORM_DATABASE_URL",
    "PORT",
    "POS_EXPORT_STREAMING",
    "PUBLIC_API_BASE_URL",
    "QUEUE_DEPTH_ALERT_THRESHOLD",
    "QUEUE_WATCHER_ENABLED",
    "QUEUE_WATCHER_INTERVAL_MS",
    "RATE_LIMIT_TENANT",
    "REDIS_HOST",
    "REDIS_PASSWORD",
    "REDIS_PORT",
    "REDIS_URL",
    "REDX_WEBHOOK_SECRET",
    "REVALIDATION_SECRET",
    "SEED_DUMMY_DATA",
    "SENTRY_DSN",
    "SQL_FAKE_DEBUG",
    "STOCK_RECONCILE_ON_BOOT",
    "STORAGE_SIGNING_SECRET",
    "STOREFRONT_INTERNAL_URL",
    "STOREFRONT_URL",
    "STORE_ALLOW_HTTP_LOOPBACK",
    "SYNC_FAILURE_NOTIFY_EMAIL",
    "TENANT_DATABASE_URL",
    "TENANT_EXPORT_MAX_ROWS",
    "TENANT_REGISTRY_REFRESH_MS",
    "THIRD_PARTY_STORES_ENABLED",
    "TIKTOK_PIXEL_CODE",
];
pub const SAAS_API_ENV_NAMES: &[&str] = &[
    "AD_DISPATCH_ENABLED",
    "AD_DISPATCH_EVENT_SOURCE_URL",
    "AD_DISPATCH_INTERVAL_MS",
    "AD_DISPATCH_SENDER",
    "AD_DISPATCH_STUB_FAIL_COUNT",
    "APP_DATA_DIR",
    "APP_ENCRYPTION_KEY",
    "AUTH_INTERNAL_URL",
    "AUTH_SERVICE_URL",
    "BILLING_CANCEL_AFTER_DAYS",
    "BILLING_JOBS_ENABLED",
    "BILLING_JOBS_INTERVAL_MS",
    "CUSTOM_DOMAIN_DNS_SERVERS",
    "CUSTOM_DOMAIN_POLL_ENABLED",
    "CUSTOM_DOMAIN_POLL_MS",
    "DATABASE_URL",
    "DEPLOYMENT_ENV",
    "ECOMATE_IMAGE_SHA",
    "ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER",
    "ECOMATE_MIGRATE_AUTO",
    "ECOMATE_MIGRATE_CONNECT_TIMEOUT_MS",
    "ECOMATE_MIGRATE_LOCK_TIMEOUT_MS",
    "ECOMATE_MIGRATE_PROD_APPROVED",
    "ECOMATE_MIGRATE_STATEMENT_TIMEOUT_MS",
    "ECOMATE_MIGRATE_STRICT_PRISMA_CHECKSUM",
    "EDGE_STAGING_APEX_HOST",
    "EDGE_STAGING_LANDING_HOST",
    "EDGE_STAGING_TLS_ASK_TOKEN",
    "EDGE_TLS_ASK_ALLOW_HOSTS",
    "EDGE_TLS_ASK_DELEGATE_SUFFIXES",
    "EDGE_TLS_ASK_DELEGATE_URL",
    "GOLDEN_ALLOW_DATABASE_URL",
    "GOLDEN_DATABASE_URL",
    "GOLDEN_PG_BIN_DIR",
    "IMPERSONATION_TTL_SECONDS",
    "INTERNAL_SERVICE_SECRET",
    "JOB_WATCHER_ENABLED",
    "JOB_WATCHER_INTERVAL_MS",
    "LANDING_INTERNAL_URL",
    "LD_LIBRARY_PATH",
    "LICENSE_ENCRYPTION_KEY",
    "LOG_LEVEL",
    "MEDIA_LOCAL_PATH",
    "MEDIA_MAX_BYTES",
    "MEDIA_PUBLIC_BASE_URL",
    "MEDIA_STORAGE_DRIVER",
    "NODE_ENV",
    "OPS_ALERT_EMAIL",
    "OPS_ALERT_MIN_INTERVAL_MS",
    "PLATFORM_ADMIN_EMAIL",
    "PLATFORM_ADMIN_NAME",
    "PLATFORM_ADMIN_PASSWORD",
    "PLATFORM_DATABASE_URL",
    "PLATFORM_LEAD_EMAIL",
    "PLATFORM_MAIL_FROM",
    "PLATFORM_PORT",
    "PROVISIONING_READY_PROBE",
    "PROVISIONING_STALE_MS",
    "PUBLIC_API_BASE_URL",
    "REDIS_URL",
    "SAAS_ALLOW_EXTERNAL_FALLBACK",
    "SAAS_APP_DOMAIN",
    "SAAS_BASE_DOMAINS",
    "SAAS_CUSTOM_DOMAIN_CNAME",
    "SAAS_CUSTOM_DOMAIN_EDGE_IPV4",
    "SAAS_CUSTOM_DOMAIN_EDGE_IPV6",
    "SAAS_FALLBACK_DOMAIN",
    "SAAS_PRIMARY_DOMAIN",
    "SAAS_PRIMARY_UNHEALTHY",
    "SENTRY_DSN",
    "SEO_INDEXING_ENABLED",
    "SIGNUP_DISPOSABLE_DOMAINS",
    "SMTP_FROM",
    "SMTP_HOST",
    "SMTP_PASS",
    "SMTP_PORT",
    "SMTP_SECURE",
    "SMTP_USER",
    "TENANT_BACKEND_URL",
    "TENANT_EXPORT_DIR",
    "TENANT_EXPORT_RETENTION_DAYS",
    "TENANT_PURGE_ENABLED",
    "TENANT_PURGE_INTERVAL_MS",
    "TENANT_RETENTION_DAYS",
    "TLS_ASK_TOKEN",
    "TLS_EXPIRY_ALERT_DAYS",
    "TLS_PRIMARY_PROBE_ENABLED",
    "TLS_PROBE_ENABLED",
    "TLS_PROBE_INTERVAL_MS",
    "TLS_PROBE_PORT",
    "TLS_PROBE_TIMEOUT_MS",
    "TURNSTILE_SECRET_KEY",
    "TURNSTILE_VERIFY_URL",
    "USAGE_REFRESH_ENABLED",
    "USAGE_REFRESH_INITIAL_DELAY_MS",
    "USAGE_REFRESH_INTERVAL_MS",
];
pub const AUTH_ENV_NAMES: &[&str] = &[
    "APP_ENCRYPTION_KEY",
    "AUTH_BASE_PROTOCOL",
    "AUTH_DB_URL",
    "AUTH_DRIZZLE_POOL_MAX",
    "AUTH_MAIL_MODE",
    "AUTH_OAUTH_SETTINGS_REFRESH_MS",
    "AUTH_ORG_LIMIT",
    "AUTH_PORT",
    "AUTH_SERVICE_URL",
    "AUTH_SMS_MODE",
    "AUTH_STAGING_PROOF_EVIDENCE",
    "AUTH_STAGING_PROOF_STATE",
    "BETTER_AUTH_SECRET",
    "INTERNAL_SERVICE_SECRET",
    "PLATFORM_DATABASE_URL",
    "TENANT_DATABASE_URL",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_ports_match_node() {
        assert_eq!(Service::TenantApi.port_env(), ("PORT", 4000));
        assert_eq!(Service::SaasApi.port_env(), ("PLATFORM_PORT", 4100));
        assert_eq!(Service::Auth.port_env(), ("AUTH_PORT", 4200));
    }

    #[test]
    fn env_inventory_counts() {
        assert_eq!(TENANT_API_ENV_NAMES.len(), 115);
        assert_eq!(SAAS_API_ENV_NAMES.len(), 96);
        assert_eq!(AUTH_ENV_NAMES.len(), 16);
        assert!(TENANT_API_ENV_NAMES.contains(&"REDIS_URL"));
        assert!(AUTH_ENV_NAMES.contains(&"BETTER_AUTH_SECRET"));
    }
}
