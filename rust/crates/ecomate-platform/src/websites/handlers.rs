//! Phase 5 lifecycle handlers. Internal routes are service-token
//! only (tenant-api proxies after its Owner/Admin gate and
//! forwards the actor in headers for audit + re-check). Console
//! config routes are operator-gated. Flag off = mutations 404
//! (dark), entitlement reports enabled:false, console config
//! stays readable/writable so Boss can pre-configure cap and
//! the extra-website add-on before enabling.

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::config::{LifecycleConfig, lifecycle_enabled};
use super::repo::{self, Actor};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, require_roles};
use crate::state::{PlatformState, token_matches};
use ecomate_core::error::HttpError;

fn internal_actor(state: &PlatformState, headers: &HeaderMap) -> Result<Actor, ApiError> {
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    if !token_matches(provided, &state.internal_token) {
        return Err(ApiError(HttpError::unauthorized("Unauthorized")));
    }
    let user_id = headers
        .get("x-actor-user-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("internal-service")
        .to_string();
    let role = headers
        .get("x-actor-role")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let name = headers
        .get("x-actor-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let email = headers
        .get("x-actor-email")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    Ok(Actor {
        user_id,
        role,
        name,
        email,
    })
}

fn require_enabled() -> Result<(), ApiError> {
    if lifecycle_enabled() {
        Ok(())
    } else {
        Err(ApiError(HttpError::not_found("Not found")))
    }
}

fn parse_uuid(raw: &str) -> Result<String, ApiError> {
    uuid::Uuid::parse_str(raw)
        .map(|_| raw.to_string())
        .map_err(|_| ApiError(HttpError::bad_request("id must be a uuid")))
}

/// GET /api/website-lifecycle/config (console READ_ROLES)
pub async fn get_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let view = state
        .read(&op, "websites.lifecycle.config.read", |conn| {
            Box::pin(async move {
                let cfg = repo::load_config(conn).await?;
                let addon = repo::extra_addon(conn, &cfg.extra_addon_slug).await?;
                Ok::<_, ApiError>(json!({
                    "enabled": lifecycle_enabled(),
                    "config": cfg.to_json(),
                    "extraAddOn": addon,
                }))
            })
        })
        .await?;
    Ok(Json(view))
}

/// PUT /api/website-lifecycle/config (console SUPERADMIN).
/// Price is set on the add-on row in console pricing, not here.
pub async fn put_config(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
    let cfg =
        LifecycleConfig::from_update(&body).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    let stored = cfg.clone();
    let view = state
        .write(&op, "websites.lifecycle.config.update", |conn| {
            Box::pin(async move {
                repo::save_config(conn, &stored).await?;
                let addon = repo::extra_addon(conn, &stored.extra_addon_slug).await?;
                Ok::<_, ApiError>(json!({
                    "enabled": lifecycle_enabled(),
                    "config": stored.to_json(),
                    "extraAddOn": addon,
                }))
            })
        })
        .await?;
    Ok(Json(view))
}

/// GET /api/internal/tenants/{tenantId}/websites/entitlement
pub async fn entitlement(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    if !lifecycle_enabled() {
        let tid = tenant_id.clone();
        let view = state
            .system_read("websites.lifecycle.entitlement.read", |conn| {
                Box::pin(async move { repo::entitlement_dark(conn, &tid).await })
            })
            .await?;
        return Ok(Json(view));
    }
    let tid = tenant_id.clone();
    let view = state
        .system_write("websites.lifecycle.entitlement", |conn| {
            Box::pin(async move { repo::reconcile(conn, &tid, &actor).await })
        })
        .await?;
    Ok(Json(view))
}

/// POST /api/internal/tenants/{tenantId}/websites/billing-sync
/// Explicit reconcile (charge enable, price set, downgrade).
pub async fn billing_sync(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    actor.require_manager()?;
    require_enabled()?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let tid = tenant_id.clone();
    let view = state
        .system_write("websites.lifecycle.billing-sync", |conn| {
            Box::pin(async move { repo::reconcile(conn, &tid, &actor).await })
        })
        .await?;
    Ok(Json(view))
}

/// POST /api/internal/tenants/{tenantId}/websites (create, 201)
pub async fn create(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let actor = internal_actor(&state, &headers)?;
    actor.require_manager()?;
    require_enabled()?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let slug = body
        .get("slug")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let tid = tenant_id.clone();
    let view = state
        .system_write("websites.lifecycle.create", |conn| {
            Box::pin(async move {
                // Configured primary domain only (never a literal):
                // empty config = website without a subdomain host.
                let primary = repo::primary_domain(conn).await;
                repo::create_website(conn, &tid, &actor, &name, &slug, primary.as_deref()).await
            })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(view)).into_response())
}

/// POST /api/internal/tenants/{tenantId}/websites/{websiteId}/template-sync
/// Service-token only; tenant-api calls after publish/rollback
/// (its writer gate already ran). Not lifecycle-gated: template
/// publish is theme-builder gated on the tenant side.
pub async fn template_sync(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, website_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let _actor = internal_actor(&state, &headers)?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let website_id = parse_uuid(&website_id)?;
    let template_id = body
        .get("templateId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let version = body
        .get("templateVersion")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    if ecomate_domain::settings::catalog_template_by_id(&template_id).is_none() {
        return Err(ApiError(HttpError::bad_request("unknown template")));
    }
    let view = state
        .system_write("websites.template-sync", |conn| {
            Box::pin(async move {
                repo::sync_template(
                    conn,
                    &tenant_id,
                    &website_id,
                    &template_id,
                    version.as_deref(),
                )
                .await
            })
        })
        .await?;
    Ok(Json(view))
}

async fn set_enabled(
    state: PlatformState,
    headers: HeaderMap,
    tenant_id: String,
    website_id: String,
    enabled: bool,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    actor.require_manager()?;
    require_enabled()?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let website_id = parse_uuid(&website_id)?;
    let view = state
        .system_write(
            if enabled {
                "websites.lifecycle.enable"
            } else {
                "websites.lifecycle.disable"
            },
            |conn| {
                Box::pin(async move {
                    repo::set_enabled(conn, &tenant_id, &actor, &website_id, enabled).await
                })
            },
        )
        .await?;
    Ok(Json(view))
}

/// POST .../websites/{websiteId}/disable
pub async fn disable(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, website_id)): Path<(String, String)>,
) -> HandlerResult {
    set_enabled(state, headers, tenant_id, website_id, false).await
}

/// POST .../websites/{websiteId}/enable
pub async fn enable(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, website_id)): Path<(String, String)>,
) -> HandlerResult {
    set_enabled(state, headers, tenant_id, website_id, true).await
}

/// POST .../websites/{websiteId}/default
pub async fn make_default(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, website_id)): Path<(String, String)>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    actor.require_manager()?;
    require_enabled()?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let website_id = parse_uuid(&website_id)?;
    let view = state
        .system_write("websites.lifecycle.default", |conn| {
            Box::pin(async move { repo::make_default(conn, &tenant_id, &actor, &website_id).await })
        })
        .await?;
    Ok(Json(view))
}

/// DELETE .../websites/{websiteId} {confirmSlug} — delete
/// request (confirmed soft-delete, 30-day domain quarantine).
pub async fn delete(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path((tenant_id, website_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    actor.require_manager()?;
    require_enabled()?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let website_id = parse_uuid(&website_id)?;
    let confirm_slug = body
        .get("confirmSlug")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let view = state
        .system_write("websites.lifecycle.delete", |conn| {
            Box::pin(async move {
                repo::delete_website(conn, &tenant_id, &actor, &website_id, &confirm_slug).await
            })
        })
        .await?;
    Ok(Json(view))
}

/// POST .../websites/choose-survivors {websiteIds:[...]}
pub async fn choose_survivors(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(tenant_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let actor = internal_actor(&state, &headers)?;
    actor.require_manager()?;
    require_enabled()?;
    let tenant_id = parse_uuid(&tenant_id)?;
    let survivor_ids: Vec<String> = body
        .get("websiteIds")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    for id in &survivor_ids {
        parse_uuid(id)?;
    }
    let view = state
        .system_write("websites.lifecycle.choose-survivors", |conn| {
            Box::pin(async move {
                repo::choose_survivors(conn, &tenant_id, &actor, &survivor_ids).await
            })
        })
        .await?;
    Ok(Json(view))
}
