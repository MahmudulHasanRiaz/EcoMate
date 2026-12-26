//! Tenants write handlers: create, lifecycle, status, cancel,
//! extend-trial, change-plan, impersonate, reset, unbind, public
//! host. Role gates are Node tenants.controller.ts exact; body
//! parsed after the gate. Seam legs fail named-501 BEFORE writes.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::config::DomainConfig;
use super::external;
use super::handlers::parse_id;
use super::pure::{
    DAY_MS, RESERVED_SLUGS, iso_ms, now_ms, parse_body, validate_cancel, validate_change_plan,
    validate_create, validate_extend_trial, validate_media_retention, validate_status,
};
use super::repo::setting_value;
use super::repo_delete;
use super::repo_lifecycle::{self, CreateInput};
use super::repo_money;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, WRITE_ROLES, require_roles};
use crate::state::PlatformState;

const SUPPORT_WRITE: [&str; 2] = ["SUPERADMIN", "SUPPORT"];

/// An impersonated session must never mint another impersonation,
/// reset an owner password, create a tenant or change a plan
/// (same bar as MFA policy/reset). Real operator sessions only.
fn reject_impersonated(op: &OperatorContext, what: &str) -> Result<(), ApiError> {
    if op.impersonated {
        return Err(ApiError(HttpError::forbidden(format!(
            "{what} is not allowed during an impersonated session"
        ))));
    }
    Ok(())
}

fn bad(msg: String) -> ApiError {
    ApiError(HttpError::bad_request(msg))
}

fn retention_days() -> i64 {
    std::env::var("TENANT_RETENTION_DAYS")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| v as i64)
        .unwrap_or(30)
}

/// POST /api/tenants (SUPERADMIN/BILLING/SUPPORT)
pub async fn create_tenant(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    reject_impersonated(&op, "Tenant creation")?;
    let dto = validate_create(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    if RESERVED_SLUGS.contains(&dto.slug.as_str()) {
        return Err(bad("This slug is reserved".to_string()));
    }
    let tenant_id = Uuid::new_v4();
    let slug = dto.slug.clone();
    let owner_password = dto.owner_password.clone();
    let (name, owner_email, owner_phone) = (
        dto.name.clone(),
        dto.owner_email.clone(),
        dto.owner_phone.clone(),
    );
    let tenant = state
        .write_audited(
            &op,
            "tenants.create",
            crate::audit::record::AuditEvent::tenant(
                tenant_id.to_string(),
                "Tenant",
                tenant_id.to_string(),
            ),
            |conn| {
                Box::pin(async move {
                    let stored = setting_value(conn, "domains").await?;
                    let config = DomainConfig::load(Some(&stored));
                    repo_lifecycle::create_tenant(
                        conn,
                        &CreateInput {
                            id: tenant_id,
                            slug: dto.slug,
                            name: dto.name,
                            owner_email: dto.owner_email,
                            owner_phone: dto.owner_phone,
                            plan_version_id: dto.plan_version_id,
                            trial_days_override: dto.trial_days,
                            primary_domain: config.primary_domain,
                            now_ms: now_ms(),
                        },
                    )
                    .await
                })
            },
        )
        .await?;
    // Synchronous provisioning leg when an owner password was
    // supplied (console create): central owner account, then
    // tenant-api bootstrap. Failure returns a plain structured
    // PROVISIONING_UNAVAILABLE error; the tenant row exists and
    // Retry provisioning re-runs the same idempotent leg.
    let mut tenant = tenant;
    if let Some(password) = &owner_password {
        let owner_created = external::ensure_central_owner(&owner_email, &name, password).await?;
        let host = tenant["domains"][0]["host"].as_str().map(str::to_string);
        let provisioned = external::provision_tenant(
            tenant_id,
            &slug,
            &name,
            &owner_email,
            owner_phone.as_deref(),
            Some(password),
            host.as_deref(),
        )
        .await?;
        if let Some(obj) = tenant.as_object_mut() {
            obj.insert(
                "provisioning".into(),
                json!({
                    "status": "SUCCEEDED",
                    "ownerAccountCreated": owner_created,
                    "result": provisioned,
                }),
            );
        }
    }
    // Node free email/SMS starter grants are best-effort post-create
    // (failure logged, create still succeeds). The balances grant
    // legs are not reachable from this module; name the seam.
    tracing::warn!(
        slug,
        "free email/SMS starter grants not applied: balances grant seam not ported in tenants"
    );
    Ok(Json(tenant))
}

/// DELETE /api/tenants/{id} (SUPERADMIN) — soft delete, idempotent.
pub async fn soft_delete(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let id = parse_id(&id)?;
    let now = now_ms();
    let (slug, deleted_at) = state
        .write(&op, "tenants.soft_delete", |conn| {
            Box::pin(async move { repo_delete::soft_delete(conn, id, now).await })
        })
        .await?;
    Ok(Json(json!({
        "id": id,
        "slug": slug,
        "status": "DELETED",
        "deletedAt": iso_ms(deleted_at),
        "purgeAfter": iso_ms(deleted_at + retention_days() * DAY_MS),
        "retentionDays": retention_days(),
    })))
}

/// POST /api/tenants/{id}/restore (SUPERADMIN/SUPPORT)
pub async fn restore(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPPORT_WRITE)?;
    let id = parse_id(&id)?;
    let tenant = state
        .write(&op, "tenants.restore", |conn| {
            Box::pin(
                async move { repo_delete::restore(conn, id, now_ms(), retention_days()).await },
            )
        })
        .await?;
    Ok(Json(tenant))
}

/// POST /api/tenants/{id}/purge (SUPERADMIN): guards, export first,
/// backend purge, platform deletes. Fail-closed at every leg.
pub async fn purge(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let id = parse_id(&id)?;
    let guard = state
        .read(&op, "tenants.purge.guard", |conn| {
            Box::pin(async move { repo_delete::lifecycle_state(conn, id).await })
        })
        .await?
        .ok_or_else(repo_lifecycle::tenant_not_found)?;
    let (slug, status, deleted_at) = guard;
    let Some(deleted_at) = deleted_at.filter(|_| status == "DELETED") else {
        return Err(bad("Tenant must be soft-deleted before purge".to_string()));
    };
    let purge_after = deleted_at + retention_days() * DAY_MS;
    if now_ms() < purge_after {
        return Err(bad(format!(
            "Retention window is still open until {}",
            iso_ms(purge_after)
        )));
    }
    // Export first: failure leaves tenant + data intact (Node).
    let exported = super::export::export_to_file(&state, id).await?;
    let backend = external::purge_backend(id, &slug).await?;
    let cutoff = now_ms() - retention_days() * DAY_MS;
    let (slug, signups_deleted, bindings_deleted) = state
        .write(&op, "tenants.purge", |conn| {
            Box::pin(async move { repo_delete::purge_rows(conn, id, cutoff).await })
        })
        .await?;
    external::notify_registry_refresh(&slug).await;
    Ok(Json(json!({
        "tenantId": id,
        "slug": slug,
        "exportPath": exported.path.to_string_lossy(),
        "exportFilename": exported.filename,
        "deletedRows": backend.get("deletedRows").and_then(Value::as_i64).unwrap_or(0),
        "mediaDeletedFiles": backend.get("mediaDeletedFiles").and_then(Value::as_i64).unwrap_or(0),
        "mediaFailedFiles": backend.get("mediaFailedFiles").cloned().unwrap_or_else(|| json!([])),
        "jobsRemoved": backend.get("jobsRemoved").and_then(Value::as_i64).unwrap_or(0),
        "signupRequestsDeleted": signups_deleted,
        "externalStoreBindingsDeleted": bindings_deleted,
        "purgedAt": iso_ms(now_ms()),
    })))
}

/// POST /api/tenants/{id}/impersonate (SUPERADMIN/SUPPORT).
/// The issued URL is Node's one-time token return: returned once,
/// never logged.
pub async fn impersonate(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPPORT_WRITE)?;
    reject_impersonated(&op, "Impersonation")?;
    let id = parse_id(&id)?;
    let guard = state
        .read(&op, "tenants.impersonate.guard", |conn| {
            Box::pin(async move { repo_lifecycle::tenant_guard(conn, id).await })
        })
        .await?
        .ok_or_else(repo_lifecycle::tenant_not_found)?;
    if guard.1 == "DELETED" {
        return Err(bad(
            "Cannot impersonate a deleted tenant; restore it first".to_string()
        ));
    }
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let issued =
        external::issue_impersonation(id, header("cookie"), header("host"), header("origin"))
            .await?;
    let expires_at = issued
        .get("expiresAt")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let ttl = std::env::var("IMPERSONATION_TTL_SECONDS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| (60..=3600).contains(v))
        .unwrap_or(900);
    let expires_in = issued
        .get("expiresInSeconds")
        .and_then(Value::as_i64)
        .unwrap_or(ttl);
    // Tenant-scoped audit row, fail-closed: if the audit write
    // fails the one-time URL is never handed out (it expires
    // unused) instead of an unaudited impersonation.
    state
        .write_audited(
            &op,
            "tenants.impersonate",
            crate::audit::record::AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_lifecycle::tenant_guard(conn, id).await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;
    tracing::info!(slug = %guard.0, "impersonation handoff issued");
    Ok(Json(json!({
        "url": issued.get("url").cloned().unwrap_or(Value::Null),
        "expiresAt": expires_at,
        "expiresInSeconds": expires_in,
    })))
}

/// POST /api/tenants/{id}/reset-owner-password (SUPERADMIN/SUPPORT)
pub async fn reset_owner_password(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPPORT_WRITE)?;
    reject_impersonated(&op, "Owner password reset")?;
    let id = parse_id(&id)?;
    let guard = state
        .read(&op, "tenants.reset_owner_password.guard", |conn| {
            Box::pin(async move { repo_lifecycle::tenant_guard(conn, id).await })
        })
        .await?
        .ok_or_else(repo_lifecycle::tenant_not_found)?;
    external::reset_owner_password(id, &guard.0, &guard.2).await?;
    state
        .write_audited(
            &op,
            "tenants.reset_owner_password",
            crate::audit::record::AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_lifecycle::tenant_guard(conn, id).await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({"sent": true, "email": guard.2})))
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
    // No job row (console-created tenant): bootstrap is
    // idempotent, so retry still runs it.
    let job = job.unwrap_or_else(|| json!({}));
    match job.get("status").and_then(Value::as_str) {
        // Node: SUCCEEDED returned as-is; RUNNING reset refused by
        // SQL and current job returned.
        Some("SUCCEEDED") | Some("RUNNING") => Ok(Json(job)),
        _ => {
            // Re-run the idempotent bootstrap leg (no password:
            // hash is dropped there; central owner links by email).
            let (slug, _status, email) = tenant.ok_or_else(repo_lifecycle::tenant_not_found)?;
            let result =
                external::provision_tenant(id, &slug, &slug, &email, None, None, None).await?;
            state
                .write_audited(
                    &op,
                    "tenants.provisioning.retry",
                    crate::audit::record::AuditEvent::tenant(
                        id.to_string(),
                        "Tenant",
                        id.to_string(),
                    ),
                    |conn| {
                        Box::pin(async move {
                            repo_lifecycle::tenant_guard(conn, id).await?;
                            Ok::<_, ApiError>(())
                        })
                    },
                )
                .await?;
            Ok(Json(json!({
                "tenantId": id, "slug": slug,
                "status": "SUCCEEDED", "result": result,
            })))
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
    let _ = parse_body(&body).map_err(bad)?;
    let tenant = state
        .read(&op, "tenants.repair_owner.guard", |conn| {
            Box::pin(async move { repo_lifecycle::tenant_guard(conn, id).await })
        })
        .await?;
    if tenant.is_none() {
        // Node repairOwner: ConflictException('Tenant not found').
        return Err(ApiError(HttpError::conflict("Tenant not found")));
    }
    if crate::proxy::internal_secret().is_none() {
        return Err(ApiError(HttpError::conflict(
            "INTERNAL_SERVICE_SECRET is not configured",
        )));
    }
    Err(ApiError::not_ported(
        "Owner repair (central identity ensure + tenant bootstrap probe leg)",
    ))
}

/// PATCH /api/tenants/{id}/status (SUPERADMIN/BILLING/SUPPORT)
pub async fn update_status(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let id = parse_id(&id)?;
    let (status, reason) = validate_status(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let _ = reason;
    let status_for_tx = status.clone();
    let (tenant, before_status, slug, _email, _name) = state
        .write_audited(
            &op,
            "tenants.status.update",
            crate::audit::record::AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_lifecycle::update_status(conn, id, &status_for_tx, now_ms()).await
                })
            },
        )
        .await?;
    // Post-commit side effects (Node statusSideEffects): mail is a
    // named seam (best-effort in Node), refresh push is real.
    if status == "SUSPENDED" && before_status != "SUSPENDED" {
        external::status_mail_seam("suspension", &slug);
    } else if status == "ACTIVE" && (before_status == "SUSPENDED" || before_status == "PAST_DUE") {
        external::status_mail_seam("reactivation", &slug);
    }
    external::push_refresh(&slug).await;
    Ok(Json(tenant))
}

/// PATCH /api/tenants/{id}/media-retention (SUPERADMIN/BILLING)
pub async fn update_media_retention(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let id = parse_id(&id)?;
    let days = validate_media_retention(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let tenant = state
        .write(&op, "tenants.media_retention.update", |conn| {
            Box::pin(async move { repo_lifecycle::update_media_retention(conn, id, days).await })
        })
        .await?;
    Ok(Json(tenant))
}

/// POST /api/tenants/{id}/extend-trial (SUPERADMIN/BILLING/SUPPORT)
pub async fn extend_trial(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let id = parse_id(&id)?;
    let days = validate_extend_trial(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let tenant = state
        .write_audited(
            &op,
            "tenants.trial.extend",
            crate::audit::record::AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(
                    async move { repo_lifecycle::extend_trial(conn, id, days, now_ms()).await },
                )
            },
        )
        .await?;
    Ok(Json(tenant))
}

/// POST /api/tenants/{id}/change-plan (SUPERADMIN/BILLING)
pub async fn change_plan(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    reject_impersonated(&op, "Plan change")?;
    let id = parse_id(&id)?;
    let dto = validate_change_plan(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    // Node prepareChangePlan: metered close-out + tax snapshot
    // prepared before the write tx (usage fetch outside any tx).
    let prepared = crate::metered::prepare_change_plan(
        &state,
        &crate::metered::PrepareInput {
            tenant_id: &id.to_string(),
            plan_version_id: &dto.plan_version_id.to_string(),
            effective_at: &dto.effective_at,
            coupon_present: dto.coupon_code.is_some(),
        },
    )
    .await?;
    let (out, slug, immediate) = state
        .write_audited(
            &op,
            "tenants.plan.change",
            crate::audit::record::AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move { repo_money::change_plan(conn, id, &dto, &prepared).await })
            },
        )
        .await?;
    if immediate {
        external::push_refresh(&slug).await;
    }
    Ok(Json(out))
}

/// POST /api/tenants/{id}/cancel (SUPERADMIN/BILLING)
pub async fn cancel(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let id = parse_id(&id)?;
    let at_period_end = validate_cancel(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let out = state
        .write_audited(
            &op,
            "tenants.cancel",
            crate::audit::record::AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(
                    async move { repo_lifecycle::cancel(conn, id, at_period_end, now_ms()).await },
                )
            },
        )
        .await?;
    Ok(Json(out))
}

/// POST /api/tenants/{id}/external-stores/{storeId}/unbind (SUPERADMIN)
pub async fn force_unbind(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, store_id)): Path<(String, String)>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let id = parse_id(&id)?;
    let store_id = parse_id(&store_id)?;
    let (binding, slug) = state
        .read(&op, "tenants.external_store.unbind.guard", |conn| {
            Box::pin(async move { repo_delete::binding_pre_read(conn, id, store_id).await })
        })
        .await?;
    let Some((binding_tenant, _, _, _)) = binding.filter(|b| b.0 == id) else {
        return Err(ApiError::not_found("External store"));
    };
    let _ = binding_tenant;
    let Some(slug) = slug else {
        return Err(repo_lifecycle::tenant_not_found());
    };
    // Tenant-side identity release BEFORE binding delete (Node).
    external::release_store_identity(id, store_id, &slug).await?;
    let deleted = state
        .write(&op, "tenants.external_store.unbind", |conn| {
            Box::pin(async move { repo_delete::delete_binding(conn, id, store_id).await })
        })
        .await?;
    if !deleted {
        return Err(ApiError::not_found("External store"));
    }
    Ok(Json(json!({"unbound": true, "storeId": store_id})))
}

/// GET /api/public/tenants/{id}/host (no auth, no PII)
pub async fn public_host(
    State(state): State<PlatformState>,
    Path(id): Path<String>,
) -> HandlerResult {
    let id = parse_id(&id)?;
    let found = state
        .system_read("tenants.public-read", |conn| {
            Box::pin(async move { repo_delete::public_host(conn, id).await })
        })
        .await?;
    let Some((slug, name, host)) = found else {
        return Err(repo_lifecycle::tenant_not_found());
    };
    let Some(host) = host else {
        return Err(ApiError(HttpError::not_found("Tenant has no usable host")));
    };
    Ok(Json(json!({
        "id": id, "slug": slug, "name": name, "host": host,
    })))
}

/// POST /api/tenants/{id}/change-plan/preview (SUPERADMIN/BILLING)
/// Body: same as change-plan. Read-only preview, no writes.
pub async fn change_plan_preview(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let id = parse_id(&id)?;
    let dto = validate_change_plan(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let out = state
        .read(&op, "tenants.plan.change.preview", |conn| {
            Box::pin(async move { repo_money::preview_change_plan(conn, id, &dto, now_ms()).await })
        })
        .await?;
    Ok(Json(out))
}
