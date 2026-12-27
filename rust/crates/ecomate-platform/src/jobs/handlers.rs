//! Jobs handlers: registry status (READ_ROLES), manual run
//! (WRITE_ROLES), TLS health read + probe run. Unknown job name
//! is a 404 after the role gate, never a fake success.

use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto::{JOBS, job_name_ok, job_spec, job_status, tls_alert_days};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, SUPERADMIN_ONLY, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn env_of(var: &str) -> Option<String> {
    std::env::var(var).ok().filter(|v| !v.is_empty())
}

fn retention_days() -> i64 {
    std::env::var("TENANT_RETENTION_DAYS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|n| (0..=3650).contains(n))
        .unwrap_or(30)
}

fn probe_timeout() -> Duration {
    let ms = std::env::var("TLS_PROBE_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(5_000)
        .clamp(500, 30_000);
    Duration::from_millis(ms)
}

fn probe_port() -> u16 {
    std::env::var("TLS_PROBE_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(443)
}

/// GET /api/jobs — registry + live counts.
pub async fn list_jobs(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (counts, history) = state
        .read(&op, "jobs.read", |conn| {
            Box::pin(async move {
                let counts = repo::job_counts(conn).await?;
                // History is best-effort display data: an AuditLog
                // read failure must not blank the jobs page.
                let history = repo::job_history(conn, 20).await.unwrap_or_default();
                Ok::<_, ApiError>((counts, history))
            })
        })
        .await?;
    let mut jobs: Vec<Value> = JOBS.iter().map(|spec| job_status(spec, &env_of)).collect();
    // Last run per job from history (newest first) — the registry
    // itself stores no run state, so this was always "Never".
    for job in &mut jobs {
        let name = job["name"].as_str().unwrap_or_default().to_string();
        if let Some(entry) = history.iter().find(|h| h["job"].as_str() == Some(&name)) {
            job["lastRunAt"] = entry["ranAt"].clone();
            job["lastRunBy"] = entry["actor"].clone();
        }
    }
    Ok(Json(
        json!({ "jobs": jobs, "counts": counts, "history": history }),
    ))
}

/// Run the TLS probe leg: read hosts, probe outside any tx,
/// stamp results in one audit write tx.
async fn run_tls_probe(state: &PlatformState, op: &OperatorContext) -> Result<Value, ApiError> {
    let hosts = state
        .read(op, "jobs.tls-health.read", |conn| {
            Box::pin(async move { repo::tls_hosts(conn, 50).await })
        })
        .await?;
    let (timeout, port) = (probe_timeout(), probe_port());
    let mut results: Vec<Value> = Vec::with_capacity(hosts.len());
    for domain in &hosts {
        let host = domain["host"].as_str().unwrap_or_default();
        let mut result = repo::probe_host(host, port, timeout).await;
        result["id"] = domain["id"].clone();
        result["tenantId"] = domain["tenantId"].clone();
        results.push(result);
    }
    let stamped = if results.is_empty() {
        0
    } else {
        let to_stamp = results.clone();
        state
            .write(op, "jobs.tls-health.write", |conn| {
                Box::pin(async move { repo::stamp_tls_results(conn, &to_stamp).await })
            })
            .await?
    };
    let alert_days = tls_alert_days(&env_of);
    let expiring = results
        .iter()
        .filter(|r| r["daysRemaining"].as_i64().is_some_and(|d| d <= alert_days))
        .count();
    Ok(json!({
        "probed": results.len(),
        "ok": results.iter().filter(|r| r["ok"] == json!(true)).count(),
        "failed": results.iter().filter(|r| r["ok"] == json!(false)).count(),
        "expiringWithinAlertDays": expiring,
        "alertDays": alert_days,
        "stamped": stamped,
        "results": results,
    }))
}

async fn run_one(
    state: &PlatformState,
    op: &OperatorContext,
    name: &str,
) -> Result<Value, ApiError> {
    if name == "tls-health" {
        return run_tls_probe(state, op).await;
    }
    let name_owned = name.to_string();
    let retention = retention_days();
    // Write tx (sweeps are SELECTs, but the run itself is an
    // operator action): purpose `jobs.run.<name>` is what the
    // durable audit sink records as the history row.
    let purpose = format!("jobs.run.{name}");
    state
        .write(op, &purpose, |conn| {
            Box::pin(async move { repo::run_sweep(conn, &name_owned, retention).await })
        })
        .await
}

/// POST /api/jobs/{name}/run (WRITE_ROLES).
pub async fn run_job(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(name): Path<String>,
) -> HandlerResult {
    // Tenant purge can hard-delete: SUPERADMIN only (cycle-11).
    // Other sweeps keep WRITE_ROLES; the console additionally
    // requires a typed confirmation for every manual run.
    let roles: &[&str] = if name == "tenant-purge" {
        &SUPERADMIN_ONLY
    } else {
        &WRITE_ROLES
    };
    let op = require_roles(&ctx, roles)?;
    if !job_name_ok(&name) || job_spec(&name).is_none() {
        return Err(ApiError(HttpError::not_found("Job not found")));
    }
    let started = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let result = run_one(&state, &op, &name).await?;
    Ok(Json(json!({
        "name": name,
        "startedAt": started,
        "result": result,
    })))
}

/// POST /api/jobs/all/run (SUPERADMIN only — includes tenant
/// purge): every registry job; per-job failures are reported,
/// never masked as success.
pub async fn run_all(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let mut results: Vec<Value> = Vec::with_capacity(JOBS.len());
    for spec in JOBS {
        match run_one(&state, &op, spec.name).await {
            Ok(result) => results.push(json!({
                "name": spec.name, "ok": true, "result": result,
            })),
            Err(e) => results.push(json!({
                "name": spec.name, "ok": false,
                "error": e.0.message.clone(),
            })),
        }
    }
    Ok(Json(json!({ "results": results })))
}

/// GET /api/jobs/tls-health (READ_ROLES).
pub async fn tls_status(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let mut out = state
        .read(&op, "jobs.tls-health.read", |conn| {
            Box::pin(async move { repo::tls_status(conn).await })
        })
        .await?;
    out["alertDays"] = json!(tls_alert_days(&env_of));
    out["enabled"] = json!(
        env_of("TLS_PROBE_ENABLED")
            .map(|v| v != "false")
            .unwrap_or(true)
    );
    Ok(Json(out))
}

/// POST /api/jobs/tls-health/run (WRITE_ROLES).
pub async fn run_tls(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let result = run_tls_probe(&state, &op).await?;
    Ok(Json(json!({ "name": "tls-health", "result": result })))
}
