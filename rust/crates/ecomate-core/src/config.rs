//! Env config parity (PLAN section 9): same env var names/defaults as Node,
//! fail-closed on missing required values. Full env inventory comes from
//! Batch 0 lane A; until then only the bind port is read.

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
