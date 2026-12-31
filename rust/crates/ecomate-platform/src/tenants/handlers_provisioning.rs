//! Provisioning operator handlers: retry + repair-owner.
//! Role gates are Node tenants.controller.ts exact.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use serde_json::Value;
use uuid::Uuid;

use super::handlers::parse_id;
use super::provisioning;
use super::pure::parse_body;
use super::repo_delete;
use super::repo_lifecycle;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, require_roles};
use crate::state::PlatformState;

const SUPPORT_WRITE: [&str; 2] = ["SUPERADMIN", "SUPPORT"];

fn bad(msg: String) -> ApiError {
    ApiError(HttpError::bad_request(msg))
}

/// POST /api/tenants/{id}/provisioning/retry (SUPERADMIN/BILLING/SUPPORT)
pub async fn retry_provisioning(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let id = parse_id(&id)?;
    let (tenant, job) = state
        .read(&op, "tenants.provisioning.retry.guard", |conn| {
            Box::pin(async move {
                let tenant = repo_lifecycle::tenant_guard(conn, id).await?;
                let job = repo_delete::latest_provisioning_job(conn, id).await?;
                Ok::<_, ApiError>((tenant, job))
            })
        })
        .await?;
    if tenant.is_none() {
        return Err(repo_lifecycle::tenant_not_found());
    }
    let Some(job) = job else {
        return Err(bad(
            "This tenant has no provisioning job to retry".to_string()
        ));
    };
    // Stale RUNNING = orphaned run (died mid-seeding): fail it
    // atomically, then fall through to the normal re-run. A
    // fresh RUNNING job is a live run and returned as-is.
    if job.get("status").and_then(Value::as_str) == Some("RUNNING") {
        let job_id = job
            .get("id")
            .and_then(Value::as_str)
            .and_then(|v| v.parse::<Uuid>().ok())
            .ok_or_else(|| bad("Provisioning job id is invalid".to_string()))?;
        if !provisioning::reclaim_stale_running(&state, &op, job_id).await? {
            return Ok(Json(job));
        }
    }
    match job.get("status").and_then(Value::as_str) {
        Some("SUCCEEDED") => Ok(Json(job)),
        _ => {
            // Re-run without the owner password (never stored):
            // identity ensure keeps the existing central user.
            let job_id = job
                .get("id")
                .and_then(Value::as_str)
                .and_then(|v| v.parse::<Uuid>().ok())
                .ok_or_else(|| bad("Provisioning job id is invalid".to_string()))?;
            // Node retry resets the primary domain to PENDING first.
            state
                .write(&op, "tenants.provisioning.retry", |conn| {
                    Box::pin(async move {
                        sqlx::query(
                            r#"UPDATE "TenantDomain" SET status = 'PENDING'::"TenantDomainStatus"
                               WHERE "tenantId"::text = $1::text AND "isPrimary" = true"#,
                        )
                        .bind(id.to_string())
                        .execute(&mut *conn)
                        .await
                        .map_err(super::repo::db_err)?;
                        Ok::<_, ApiError>(())
                    })
                })
                .await?;
            let job = provisioning::run_job(&state, &op, job_id, None).await?;
            Ok(Json(job))
        }
    }
}

/// POST /api/tenants/{id}/repair-owner (SUPERADMIN/SUPPORT)
pub async fn repair_owner(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPPORT_WRITE)?;
    let id = parse_id(&id)?;
    let tenant = state
        .read(&op, "tenants.repair_owner.guard", |conn| {
            Box::pin(async move { repo_lifecycle::tenant_guard(conn, id).await })
        })
        .await?;
    if tenant.is_none() {
        // Node repairOwner: ConflictException('Tenant not found').
        return Err(ApiError(HttpError::conflict("Tenant not found")));
    }
    let body = parse_body(&body).map_err(bad)?;
    let owner_password = match body.get("ownerPassword") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let pw = v
                .as_str()
                .ok_or_else(|| bad("ownerPassword must be a string".to_string()))?;
            if !(8..=72).contains(&pw.chars().count()) {
                return Err(bad(
                    "ownerPassword must be longer than or equal to 8 and shorter than or equal to 72 characters"
                        .to_string(),
                ));
            }
            Some(pw.to_string())
        }
    };
    let out = provisioning::repair_owner(&state, &op, id, owner_password.as_deref()).await?;
    Ok(Json(out))
}
