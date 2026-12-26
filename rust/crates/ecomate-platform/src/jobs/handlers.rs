//! Jobs handlers: registry status (READ_ROLES), manual run
//! (WRITE_ROLES), TLS health read + probe run. Unknown job name
//! is a 404 after the role gate, never a fake success.

use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto::{JOBS, job_name_ok, job_spec, job_status, run_counts_errors, tls_alert_days};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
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
                let history = repo::job_history(conn, 200).await?;
                Ok::<_, ApiError>((counts, history))
            })
        })
        .await?;
    let mut jobs: Vec<Value> = JOBS.iter().map(|spec| job_status(spec, &env_of)).collect();
    for job in &mut jobs {
        let name = job["name"].as_str().unwrap_or_default().to_string();
        if let Some(last) = history.iter().find(|h| h["job"].as_str() == Some(&name)) {
            job["lastRunAt"] = last["ranAt"].clone();
            job["lastResult"] = json!({
                "job": name,
                "ranAt": last["ranAt"],
                "counts": last["counts"],
                "errors": last["errors"],
            });
            let errs = last["errors"].as_array().cloned().unwrap_or_default();
            job["lastError"] = if errs.is_empty() {
                Value::Null
            } else {
                json!(
                    errs.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("; ")
                )
            };
        }
    }
    Ok(Json(json!({
        "jobs": jobs, "counts": counts, "history": history,
    })))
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
    let result = if name == "tls-health" {
        run_tls_probe(state, op).await?
    } else if name == "usage-refresh" {
        // Real refresh leg (same as POST /api/usage/refresh), not
        // the freshness check that used to stand in for it.
        crate::usage::refresh_all(state, op).await?
    } else {
        let name_owned = name.to_string();
        let retention = retention_days();
        state
            .read(op, "jobs.run.check", |conn| {
                Box::pin(async move { repo::run_sweep(conn, &name_owned, retention).await })
            })
            .await?
    };
    // History row (AuditLog jobs.run) in its own write tx; the
    // central audit writer inserts it with counts/errors/result.
    let (counts, errors) = run_counts_errors(&result);
    let event = crate::audit::record::AuditEvent {
        entity: Some("Job".into()),
        entity_id: Some(name.to_string()),
        after: Some(json!({
            "counts": counts, "errors": errors, "result": result,
        })),
        ..Default::default()
    };
    let recorded = result.clone();
    state
        .write_audited(op, "jobs.run", event, |_conn| {
            Box::pin(async move { Ok::<_, ApiError>(recorded) })
        })
        .await
}

/// POST /api/jobs/{name}/run (WRITE_ROLES).
pub async fn run_job(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(name): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    if !job_name_ok(&name) || job_spec(&name).is_none() {
        return Err(ApiError(HttpError::not_found("Job not found")));
    }
    let started = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let result = run_one(&state, &op, &name).await?;
    let (counts, errors) = run_counts_errors(&result);
    Ok(Json(json!({
        "name": name,
        "job": name,
        "startedAt": started,
        "ranAt": started,
        "counts": counts,
        "errors": errors,
        "result": result,
    })))
}

/// POST /api/jobs/all/run (WRITE_ROLES): every registry job;
/// per-job failures are reported, never masked as success.
pub async fn run_all(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let mut results: Vec<Value> = Vec::with_capacity(JOBS.len());
    for spec in JOBS {
        match run_one(&state, &op, spec.name).await {
            Ok(result) => {
                let (counts, errors) = run_counts_errors(&result);
                results.push(json!({
                    "name": spec.name, "ok": true,
                    "counts": counts, "errors": errors, "result": result,
                }));
            }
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
    let result = run_one(&state, &op, "tls-health").await?;
    let (counts, errors) = run_counts_errors(&result);
    Ok(Json(json!({
        "name": "tls-health", "counts": counts, "errors": errors,
        "result": result,
    })))
}

/// GET /api/jobs/history (READ_ROLES): recent manual run rows.
pub async fn job_history(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let history = state
        .read(&op, "jobs.history.read", |conn| {
            Box::pin(async move { repo::job_history(conn, 100).await })
        })
        .await?;
    Ok(Json(json!({ "history": history })))
}
