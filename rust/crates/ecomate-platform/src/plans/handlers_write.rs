//! Plans write handlers (wave 24 lane B). Node plans.service:
//! create/addVersion/update/archive/setDefault/applyVersion.
//! Apply entitlement-refresh push is non-fatal in Node (warn
//! only); no Rust seam, so a warn names it, DB leg proceeds.

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    CreatePlan, UpdatePlan, assert_closure, assert_known_features, assert_limits, bad, conflict,
    parse_create, parse_update, parse_version,
};
use super::logic::{
    iso_of_ms, now_ms, parse_iso_ms, payg_check, rate_change_notice, resolve_pricing,
};
use super::pricing::{metering_rate, normalize_plan, normalize_version};
use super::repo_write::{self, ResolvedVersion};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_roles};
use crate::state::PlatformState;

fn write_op(ctx: &Option<Extension<OperatorContext>>) -> Result<OperatorContext, ApiError> {
    require_roles(ctx, &WRITE_ROLES)
}
fn uuid_param(s: &str) -> Result<Uuid, ApiError> {
    s.parse::<Uuid>()
        .map_err(|_| bad("Validation failed (uuid is expected)"))
}
fn created(v: Value) -> Response {
    (StatusCode::CREATED, Json(v)).into_response()
}
fn not_found_plan() -> ApiError {
    ApiError(HttpError::not_found("Plan not found"))
}
fn not_found_version() -> ApiError {
    ApiError(HttpError::not_found("Plan version not found"))
}

/// POST /api/plans (WRITE_ROLES, 201).
pub async fn create_plan(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let op = write_op(&ctx)?;
    let dto: CreatePlan = parse_create(&body)?;
    let slug = dto.slug.clone();
    let existing = state
        .read(&op, "plans.read", |conn| {
            Box::pin(async move { repo_write::plan_by_slug(conn, &slug).await })
        })
        .await?;
    if existing.is_some() {
        return Err(conflict("Plan slug already exists"));
    }
    assert_known_features(dto.version.features.as_deref())?;
    assert_closure(dto.version.features.as_deref(), "This plan")?;
    assert_limits(dto.version.limits.as_ref())?;
    let resolved = resolve_pricing(&dto.version, None)?;
    let rate = metering_rate(&resolved.pricing);
    let (rates, defaults) = state
        .read(&op, "plans.read", |conn| {
            Box::pin(async move {
                Ok::<_, ApiError>((
                    repo_write::active_plan_rates(conn).await?,
                    repo_write::trial_defaults(conn).await?,
                ))
            })
        })
        .await?;
    payg_check(&dto.slug, rate, &rates)?;
    let version = ResolvedVersion {
        version: 1,
        price: resolved.price,
        currency: resolved.currency,
        interval: resolved.interval,
        interval_days: resolved.interval_days,
        trial_days: dto.version.trial_days.unwrap_or(defaults.0),
        features: dto.version.features.clone().unwrap_or_default(),
        limits: dto.version.limits.clone().unwrap_or_else(|| json!({})),
        pricing: resolved.pricing,
        grace_days: dto.version.grace_days.unwrap_or(defaults.1),
        effective_from_ms: dto.version.effective_from.as_deref().and_then(parse_iso_ms),
    };
    let plan = state
        .write(&op, "plans.write", |conn| {
            Box::pin(async move { repo_write::create_plan(conn, &dto, &version).await })
        })
        .await?;
    Ok(created(normalize_plan(plan)))
}

/// POST /api/plans/{id}/versions (WRITE_ROLES, 201).
pub async fn add_version(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let op = write_op(&ctx)?;
    let plan_id = uuid_param(&id)?;
    let dto = parse_version(&body)?;
    let (plan, latest, rates, defaults) = state
        .read(&op, "plans.read", |conn| {
            Box::pin(async move {
                Ok::<_, ApiError>((
                    repo_write::plan_by_id(conn, plan_id).await?,
                    repo_write::latest_version(conn, plan_id).await?,
                    repo_write::active_plan_rates(conn).await?,
                    repo_write::trial_defaults(conn).await?,
                ))
            })
        })
        .await?;
    let Some(plan) = plan else {
        return Err(not_found_plan());
    };
    assert_known_features(dto.features.as_deref())?;
    if dto.features.is_some() {
        assert_closure(dto.features.as_deref(), "This plan version")?;
    }
    assert_limits(dto.limits.as_ref())?;
    let resolved = resolve_pricing(&dto, latest.as_ref())?;
    let effective = rate_change_notice(latest.as_ref(), &resolved, dto.effective_from.as_deref())?;
    let slug = plan["slug"].as_str().unwrap_or_default().to_string();
    payg_check(&slug, metering_rate(&resolved.pricing), &rates)?;
    let latest_i64 = |key: &str| {
        latest
            .as_ref()
            .and_then(|l| l.get(key))
            .and_then(Value::as_i64)
    };
    let version = ResolvedVersion {
        version: latest_i64("version").unwrap_or(0) + 1,
        price: resolved.price,
        currency: resolved.currency,
        interval: resolved.interval,
        interval_days: resolved.interval_days,
        trial_days: dto
            .trial_days
            .or_else(|| latest_i64("trialDays"))
            .unwrap_or(defaults.0),
        features: dto
            .features
            .clone()
            .or_else(|| {
                latest
                    .as_ref()
                    .and_then(|l| l.get("features"))
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|f| f.as_str().map(str::to_string))
                            .collect()
                    })
            })
            .unwrap_or_default(),
        limits: dto
            .limits
            .clone()
            .or_else(|| latest.as_ref().and_then(|l| l.get("limits")).cloned())
            .unwrap_or_else(|| json!({})),
        pricing: resolved.pricing,
        grace_days: dto
            .grace_days
            .or_else(|| latest_i64("graceDays"))
            .unwrap_or(defaults.1),
        effective_from_ms: effective,
    };
    let created_version = state
        .write(&op, "plans.write", |conn| {
            Box::pin(async move { repo_write::add_version(conn, plan_id, &version).await })
        })
        .await?;
    Ok(created(normalize_version(created_version)))
}

async fn update_inner(
    state: &PlatformState,
    op: &OperatorContext,
    id: Uuid,
    patch: UpdatePlan,
) -> Result<Value, ApiError> {
    state
        .write(op, "plans.write", |conn| {
            Box::pin(async move {
                if repo_write::plan_by_id(conn, id).await?.is_none() {
                    return Err(not_found_plan());
                }
                // The signup-default plan can never be archived or
                // deactivated (archive endpoint and PATCH alike):
                // new signups would have no version to provision
                // onto. Move the default first, then archive.
                if patch.is_active == Some(false)
                    && repo_write::plan_has_default_version(conn, id).await?
                {
                    return Err(bad(
                        "This plan is the signup default and cannot be archived. \
                         Set another version as the signup default first.",
                    ));
                }
                repo_write::update_metadata(conn, id, &patch)
                    .await?
                    .ok_or_else(not_found_plan)
            })
        })
        .await
}

/// PATCH /api/plans/{id} (WRITE_ROLES).
pub async fn update_plan(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = write_op(&ctx)?;
    let id = uuid_param(&id)?;
    let patch = parse_update(&body)?;
    Ok(Json(update_inner(&state, &op, id, patch).await?))
}

/// POST /api/plans/{id}/archive (WRITE_ROLES, 201).
pub async fn archive_plan(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let op = write_op(&ctx)?;
    let id = uuid_param(&id)?;
    let patch = UpdatePlan {
        is_active: Some(false),
        is_public: Some(false),
        ..Default::default()
    };
    Ok(created(update_inner(&state, &op, id, patch).await?))
}

/// POST /api/plans/{id}/restore (WRITE_ROLES, 201). Inverse of
/// archive: reactivates the plan. Visibility is NOT restored —
/// archive forced isPublic=false and silently republishing a
/// plan to signup would be a pricing decision, so the operator
/// re-publishes explicitly via Edit when ready.
pub async fn restore_plan(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let op = write_op(&ctx)?;
    let id = uuid_param(&id)?;
    let patch = UpdatePlan {
        is_active: Some(true),
        ..Default::default()
    };
    Ok(created(update_inner(&state, &op, id, patch).await?))
}

/// POST /api/plans/{id}/versions/{versionId}/set-default (201).
pub async fn set_default(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, version_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let op = write_op(&ctx)?;
    let plan_id = uuid_param(&id)?;
    let version_id = uuid_param(&version_id)?;
    let result = state
        .write(&op, "plans.write", |conn| {
            Box::pin(async move {
                let Some((owner, version, archived, plan_active, _, _)) =
                    repo_write::version_guard(conn, version_id).await?
                else {
                    return Err(not_found_version());
                };
                if owner != plan_id {
                    return Err(not_found_version());
                }
                if archived {
                    return Err(bad("This plan version is archived"));
                }
                if !plan_active {
                    return Err(bad(
                        "This plan is inactive; its versions cannot be the signup default",
                    ));
                }
                if !repo_write::set_default(conn, version_id).await? {
                    return Err(not_found_version());
                }
                Ok::<_, ApiError>(json!({
                    "id": version_id, "planId": plan_id,
                    "version": version, "isDefault": true,
                }))
            })
        })
        .await?;
    Ok(created(result))
}

/// POST /api/plans/{id}/versions/{versionId}/apply (201).
pub async fn apply_version(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path((id, version_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> Result<Response, ApiError> {
    let op = write_op(&ctx)?;
    let plan_id = uuid_param(&id)?;
    let version_id = uuid_param(&version_id)?;
    let dry_run = body
        .as_ref()
        .and_then(|Json(b)| b.get("dryRun"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let (guard, affected) = state
        .read(&op, "plans.read", |conn| {
            Box::pin(async move {
                Ok::<_, ApiError>((
                    repo_write::version_guard(conn, version_id).await?,
                    repo_write::affected(conn, plan_id, version_id).await?,
                ))
            })
        })
        .await?;
    let Some((owner, version, archived, _, features, limits)) = guard else {
        return Err(not_found_version());
    };
    if owner != plan_id {
        return Err(not_found_version());
    }
    if archived {
        return Err(bad("This plan version is archived"));
    }
    let tenants: Vec<Value> = affected
        .iter()
        .map(|a| {
            json!({
                "tenantId": a.tenant_id, "tenantName": a.tenant_name,
                "tenantSlug": a.tenant_slug, "fromVersionId": a.from_version_id,
                "status": a.status,
            })
        })
        .collect();
    if !dry_run {
        let now = now_ms();
        let snapshot = json!({
            "features": features, "limits": limits,
            "changedAt": iso_of_ms(now),
        });
        for sub in &affected {
            // One tx per subscription (Node loop semantics).
            let sub = sub.clone();
            let snapshot = snapshot.clone();
            state
                .write(&op, "plans.write", move |conn| {
                    Box::pin(async move {
                        repo_write::apply_one(conn, &sub, version_id, &snapshot, now).await
                    })
                })
                .await?;
        }
        if !affected.is_empty() {
            tracing::warn!(
                "Entitlement refresh push seam (TenantRefreshService.pushRefresh) not wired in Rust after plan version apply; tenants refresh on next pull"
            );
        }
    }
    Ok(created(json!({
        "planId": plan_id, "versionId": version_id, "version": version,
        "dryRun": dry_run, "affected": tenants.len(), "tenants": tenants,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_parse_and_boundary() {
        assert_eq!(parse_iso_ms("1970-01-01"), Some(0));
        assert_eq!(
            parse_iso_ms("2027-01-01T00:00:00+06:00"),
            parse_iso_ms("2026-12-31T18:00:00Z")
        );
        assert_eq!(iso_of_ms(0), "1970-01-01T00:00:00.000Z");
    }
}
