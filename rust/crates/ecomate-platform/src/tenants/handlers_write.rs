//! Tenants write handlers: create, lifecycle, status, cancel,
//! extend-trial, change-plan, impersonate, reset, unbind, public
//! host. Role gates are Node tenants.controller.ts exact; body
//! parsed after the gate. Seam legs fail named-501 BEFORE writes.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::config::DomainConfig;
use super::external;
use super::handlers::parse_id;
use super::provisioning::{self, TenantRef};
use super::provisioning_legs;
use super::pure::{
    DAY_MS, RESERVED_SLUGS, iso_ms, now_ms, parse_body, validate_cancel, validate_change_plan,
    validate_correct_owner_email, validate_create, validate_extend_trial, validate_media_retention,
    validate_status,
};
use super::repo::{self, setting_value};
use super::repo_delete;
use super::repo_lifecycle::{self, CreateInput};
use super::repo_money;
use crate::audit::record::AuditEvent;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, WRITE_ROLES, require_roles};
use crate::state::PlatformState;

const SUPPORT_WRITE: [&str; 2] = ["SUPERADMIN", "SUPPORT"];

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

/// GET /api/tenants/owner-identity?email= (operator roles):
/// does this owner email already have a central EcoMate
/// account? Lets the console show the existing-account path
/// (link, current password) instead of a new-password field
/// that would silently not apply. Existence only — no user
/// record details leave this endpoint.
pub async fn owner_identity(
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> HandlerResult {
    require_roles(&ctx, &READ_ROLES)?;
    let email = q
        .get("email")
        .map(|e| e.trim().to_lowercase())
        .filter(|e| super::pure::email_shape_ok(e))
        .ok_or_else(|| bad("email must be an email".to_string()))?;
    let existing = provisioning_legs::lookup_owner_identity(&email)
        .await
        .map_err(|e| ApiError(HttpError::new(502, e)))?;
    Ok(Json(json!({
        "email": email,
        "exists": existing.is_some(),
        "emailVerified": existing
            .as_ref()
            .and_then(|u| u.get("emailVerified"))
            .and_then(Value::as_bool),
    })))
}

/// POST /api/tenants (SUPERADMIN/BILLING/SUPPORT). With an
/// ownerPassword the tenant is provisioned synchronously through
/// the same path as a verified signup (synthetic VERIFIED signup
/// plus provisioning run); the response is the post-run detail:
/// TRIAL on success, PROVISIONING with a FAILED job on failure.
/// Without a password the tenant is created unprovisioned.
pub async fn create_tenant(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let dto = validate_create(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    if RESERVED_SLUGS.contains(&dto.slug.as_str()) {
        return Err(bad("This slug is reserved".to_string()));
    }
    // Identity preflight BEFORE any write: an existing central
    // account must never silently ignore a supplied password
    // (owner then cannot sign in with it), and an operator must
    // never take over an existing account by setting its
    // password through tenant-create. Existing-account mode
    // links the account and provisions without a password.
    if dto.owner_password.is_some() || dto.owner_existing_account {
        let existing = provisioning_legs::lookup_owner_identity(&dto.owner_email)
            .await
            .map_err(|e| ApiError(HttpError::new(502, e)))?;
        provisioning_legs::identity_create_decision(
            existing.is_some(),
            dto.owner_password.is_some(),
            dto.owner_existing_account,
        )
        .map_err(|m| ApiError(HttpError::conflict(m.to_string())))?;
    }
    let provision = dto.owner_password.is_some() || dto.owner_existing_account;
    // Hash before any write. Existing-account mode hashes a
    // random throwaway secret for the bootstrap shape check
    // only; the central credential is untouched and the
    // throwaway is never stored or disclosed. (bounded blocking pool in ecomate-auth
    // is for the auth service; here one operator action, spawn_blocking).
    let password_hash = match &dto.owner_password {
        Some(pw) => {
            let pw = pw.clone();
            Some(
                tokio::task::spawn_blocking(move || {
                    ecomate_auth::formats::hash_scrypt_password(&pw)
                })
                .await
                .map_err(|_| ApiError(HttpError::internal()))?
                .map_err(|_| ApiError(HttpError::internal()))?,
            )
        }
        None if dto.owner_existing_account => {
            let throwaway = ecomate_auth::formats::random_hex(32);
            Some(
                tokio::task::spawn_blocking(move || {
                    ecomate_auth::formats::hash_scrypt_password(&throwaway)
                })
                .await
                .map_err(|_| ApiError(HttpError::internal()))?
                .map_err(|_| ApiError(HttpError::internal()))?,
            )
        }
        None => None,
    };
    let tenant_id = Uuid::new_v4();
    let slug = dto.slug.clone();
    let tenant_ref = TenantRef {
        id: tenant_id,
        slug: dto.slug.clone(),
        name: dto.name.clone(),
        owner_email: dto.owner_email.clone(),
        owner_phone: dto.owner_phone.clone(),
    };
    let (tenant, job_id) = state
        .write_audited(
            &op,
            "tenants.create",
            AuditEvent::tenant(tenant_id.to_string(), "Tenant", tenant_id.to_string()),
            |conn| {
                let tenant_ref = tenant_ref.clone();
                Box::pin(async move {
                    let stored = setting_value(conn, "domains").await?;
                    let config = DomainConfig::load(Some(&stored));
                    let tenant = repo_lifecycle::create_tenant(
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
                            provision,
                        },
                    )
                    .await?;
                    let job_id = match &password_hash {
                        Some(hash) => {
                            let (_, job_id) = provisioning::insert_signup_and_job(
                                conn,
                                &tenant_ref,
                                hash,
                                now_ms(),
                            )
                            .await?;
                            Some(job_id)
                        }
                        None => None,
                    };
                    Ok::<_, ApiError>((tenant, job_id))
                })
            },
        )
        .await?;
    // Node free email/SMS starter grants are best-effort post-create
    // (failure logged, create still succeeds). The balances grant
    // legs are not reachable from this module; name the seam.
    tracing::warn!(
        slug,
        "free email/SMS starter grants not applied: balances grant seam not ported in tenants"
    );
    let Some(job_id) = job_id else {
        return Ok(Json(tenant));
    };
    let job = provisioning::run_job(&state, &op, job_id, dto.owner_password.as_deref()).await?;
    // Audit the provisioning outcome (Node tenant.provisioning).
    let _ = state
        .write_audited(
            &op,
            "tenants.provisioning",
            AuditEvent::tenant(tenant_id.to_string(), "Tenant", tenant_id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_lifecycle::tenant_guard(conn, tenant_id).await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await;
    tracing::info!(
        slug,
        job_status = job
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or_default(),
        "tenant provisioning run finished"
    );
    // Re-fetch so the caller sees the post-run status.
    let detail = state
        .read(&op, "tenants.detail", |conn| {
            Box::pin(async move { repo::detail_tenant(conn, tenant_id).await })
        })
        .await?;
    Ok(Json(detail.unwrap_or(tenant)))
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
        .write_audited(
            &op,
            "tenants.soft_delete",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| Box::pin(async move { repo_delete::soft_delete(conn, id, now).await }),
        )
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
        .write_audited(
            &op,
            "tenants.restore",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(
                    async move { repo_delete::restore(conn, id, now_ms(), retention_days()).await },
                )
            },
        )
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
        .write_audited(
            &op,
            "tenants.purge",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| Box::pin(async move { repo_delete::purge_rows(conn, id, cutoff).await }),
        )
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
    // Audit-touch write tx (Node audit.record post-issue).
    let _ = state
        .write_audited(
            &op,
            "tenants.impersonate",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_lifecycle::tenant_guard(conn, id).await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await;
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
    let id = parse_id(&id)?;
    let guard = state
        .read(&op, "tenants.reset_owner_password.guard", |conn| {
            Box::pin(async move { repo_lifecycle::tenant_guard(conn, id).await })
        })
        .await?
        .ok_or_else(repo_lifecycle::tenant_not_found)?;
    external::reset_owner_password(id, &guard.0, &guard.2).await?;
    let _ = state
        .write_audited(
            &op,
            "tenants.reset_owner_password",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move {
                    repo_lifecycle::tenant_guard(conn, id).await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await;
    Ok(Json(json!({"sent": true, "email": guard.2})))
}

/// PATCH /api/tenants/{id}/owner-email (SUPERADMIN only, audited).
/// Corrects a misspelled owner email everywhere it is the login:
/// central auth user (same user id, sessions/org/member rows keep
/// working), Tenant.ownerEmail, then repair relinks the tenant
/// owner profile. Optional ownerPassword sets the password in the
/// same action. Refuses when the new email belongs to a different
/// central user — never merges accounts silently.
pub async fn correct_owner_email(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    body: Bytes,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let id = parse_id(&id)?;
    let dto = validate_correct_owner_email(&parse_body(&body).map_err(bad)?).map_err(bad)?;
    let guard = state
        .read(&op, "tenants.correct_owner_email.guard", |conn| {
            Box::pin(async move { repo_lifecycle::tenant_guard(conn, id).await })
        })
        .await?
        .ok_or_else(repo_lifecycle::tenant_not_found)?;
    let old_email = guard.2.trim().to_lowercase();
    let new_email = dto.owner_email.clone();
    if old_email == new_email && dto.owner_password.is_none() {
        return Err(bad(
            "ownerEmail is already the tenant owner email".to_string()
        ));
    }
    // Central identity first: a conflict/failure here leaves the
    // tenant row untouched.
    let lookup = |email: String| async move {
        super::provisioning_legs::auth_call(
            "GET",
            &format!(
                "/internal/users/by-email?email={}",
                crate::proxy::encode_component(&email)
            ),
            None,
            200,
            "fetch central user by email",
        )
        .await
    };
    let conflict = |m: String| ApiError(HttpError::conflict(m));
    let old_user = lookup(old_email.clone()).await.map_err(conflict)?;
    let old_user_id = old_user
        .as_ref()
        .and_then(|u| u.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);
    if old_email != new_email
        && let Some(existing) = lookup(new_email.clone()).await.map_err(conflict)?
        && existing.get("id").and_then(Value::as_str) != old_user_id.as_deref()
    {
        return Err(conflict(
            "That email already belongs to a different account; refusing to merge accounts"
                .to_string(),
        ));
    }
    if let Some(user_id) = &old_user_id {
        let mut patch = json!({"email": new_email, "emailVerified": true});
        if let Some(pw) = &dto.owner_password {
            patch["password"] = json!(pw);
        }
        super::provisioning_legs::auth_call(
            "PATCH",
            &format!(
                "/internal/users/{}",
                crate::proxy::encode_component(user_id)
            ),
            Some(&patch),
            200,
            "correct central user email",
        )
        .await
        .map_err(conflict)?;
    }
    // Audited tenant-row update (old -> new in the action name's
    // event; emails themselves are operator-visible tenant data).
    let new_for_tx = new_email.clone();
    state
        .write_audited(
            &op,
            "tenants.owner_email.correct",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"UPDATE "Tenant" SET "ownerEmail" = $2, "updatedAt" = $3::timestamp
                           WHERE id::text = $1::text"#,
                    )
                    .bind(id.to_string())
                    .bind(&new_for_tx)
                    .bind(super::pure::wall_ms(now_ms()))
                    .execute(&mut *conn)
                    .await
                    .map_err(super::repo::db_err)?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;
    // Relink tenant owner profile + org under the corrected email;
    // creates the central user when the old one never existed.
    let repaired =
        provisioning::repair_owner(&state, &op, id, dto.owner_password.as_deref()).await?;
    tracing::info!(slug = %guard.0, "tenant owner email corrected");
    Ok(Json(json!({
        "tenantId": id.to_string(),
        "slug": guard.0,
        "previousOwnerEmail": old_email,
        "ownerEmail": new_email,
        "passwordSet": dto.owner_password.is_some(),
        "ready": repaired.get("ready").cloned().unwrap_or(json!(true)),
    })))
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
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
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
        .write_audited(
            &op,
            "tenants.media_retention.update",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(
                    async move { repo_lifecycle::update_media_retention(conn, id, days).await },
                )
            },
        )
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
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| {
                Box::pin(
                    async move { repo_lifecycle::extend_trial(conn, id, days, now_ms()).await },
                )
            },
        )
        .await?;
    Ok(Json(tenant))
}

/// POST /api/tenants/{id}/comp-activate (SUPERADMIN/BILLING):
/// non-expiring comp activation for demo/operator tenants — no
/// invoice, no trial end, no period end. Audited.
pub async fn comp_activate(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let id = parse_id(&id)?;
    let tenant = state
        .write_audited(
            &op,
            "tenants.comp.activate",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| Box::pin(async move { repo_lifecycle::comp_activate(conn, id, now_ms()).await }),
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
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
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
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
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
        .write_audited(
            &op,
            "tenants.external_store.unbind",
            AuditEvent::tenant(id.to_string(), "Tenant", id.to_string()),
            |conn| Box::pin(async move { repo_delete::delete_binding(conn, id, store_id).await }),
        )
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
