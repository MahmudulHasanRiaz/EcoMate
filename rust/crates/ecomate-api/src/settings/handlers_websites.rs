//! Multiple EcoMate Website — Phase 3 settings reorganize.
//! Website entity lives in the platform DB (Phase 1); per-website
//! settings live in the tenant DB `WebsiteSetting`. This module is
//! the minimal read/write surface for Sales Channels -> EcoMate
//! Website: list (platform proxy), settings read (website rows +
//! General defaults), validated per-key write, override clear.
//! Overlap: Lane A (Phase 2 domain/cache) also touches platform
//! domains + tenant settings — coordinate before push.
use super::dto::*;
use super::handlers::{SettingsState, gated_feature_for_key, held, ro, rw, tenant};
use super::repo;
use crate::guard::{AuthUser, UserRole, can_use};
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use ecomate_domain::settings::{
    SettingScope, is_secret_setting_key, redact_secret_settings, validate_setting_write,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::Duration;
use uuid::Uuid;

fn require_website_feature(ctx: &Option<Extension<TenantContext>>) -> Result<(), ApiError> {
    if can_use(&held(ctx), "storefront") {
        Ok(())
    } else {
        Err(ApiError::forbidden(
            "Feature \"storefront\" is not included in your plan",
        ))
    }
}

fn parse_website_id(raw: &str) -> Result<Uuid, ApiError> {
    raw.parse()
        .map_err(|_| ApiError::bad("website id must be a uuid"))
}

/// GET /api/websites — platform Website rows for this tenant
/// (name/domain/status/template), via the internal service token,
/// same pattern as tenant domains.
pub async fn list_websites(ctx: Option<Extension<TenantContext>>) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if base.is_empty() || secret.is_empty() {
        return Err(ApiError(ecomate_core::error::HttpError::new(
            503,
            "EcoMate Website is not configured for this workspace \
             (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)",
        )));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| {
            ApiError(ecomate_core::error::HttpError::new(
                502,
                "Platform websites request failed",
            ))
        })?;
    let res = client
        .get(format!(
            "{}/internal/tenants/{t}/websites",
            base.trim_end_matches('/')
        ))
        .header("x-platform-service-token", &secret)
        .send()
        .await
        .map_err(|_| {
            ApiError(ecomate_core::error::HttpError::new(
                502,
                "Platform websites request failed",
            ))
        })?;
    let status = res.status().as_u16();
    let parsed = res.json::<Value>().await.unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let message = parsed
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("Platform websites request failed ({status})"));
        return Err(ApiError(ecomate_core::error::HttpError::new(
            status, message,
        )));
    }
    Ok(Json(parsed))
}

/// GET /api/websites/{id}/settings — website rows (B values + C
/// overrides) and General rows (C defaults; B dual-read during the
/// migration soak). Secrets are presence-only, like get_all.
pub async fn get_website_settings(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let website_id = parse_website_id(&id)?;
    type SettingRows = Vec<(String, String)>;
    let (website_rows, general_rows): (SettingRows, SettingRows) =
        with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let website: Vec<(String, String)> = sqlx::query_as(
                    r#"SELECT key, value FROM "WebsiteSetting"
                       WHERE tenant_id = $1::uuid AND website_id = $2::uuid
                       ORDER BY key"#,
                )
                .bind(t)
                .bind(website_id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let general: Vec<(String, String)> = sqlx::query_as(
                    r#"SELECT key, value FROM "SystemSetting"
                       WHERE tenant_id = $1::uuid AND key <> 'mfa_policy'
                       ORDER BY key"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>((website, general))
            })
        })
        .await?;
    let mut website: BTreeMap<String, String> = website_rows.into_iter().collect();
    let mut general: BTreeMap<String, String> = general_rows.into_iter().collect();
    for map in [&mut website, &mut general] {
        redact_secret_settings(map);
        // Presence-only for any remaining secret-shaped key.
        let secret_keys: Vec<String> = map
            .keys()
            .filter(|k| is_secret_setting_key(k))
            .cloned()
            .collect();
        for k in secret_keys {
            if map.get(&k).is_some_and(|v| !v.is_empty()) {
                map.insert(format!("{k}_set"), "true".into());
            }
            map.insert(k, String::new());
        }
    }
    Ok(Json(json!({
        "websiteId": website_id.to_string(),
        "website": website,
        "general": general,
    })))
}

fn require_settings_writer(user: &Option<Extension<AuthUser>>) -> Result<(), ApiError> {
    // Settings edit permission: Owner/Admin (route meta also gates
    // admin_settings). Staff without it never see the UI.
    match user.as_ref().map(|Extension(u)| u.role) {
        Some(UserRole::Superadmin | UserRole::Admin) => Ok(()),
        _ => Err(ApiError::forbidden(
            "Only admins may change EcoMate Website settings",
        )),
    }
}

/// PUT /api/websites/{id}/settings/{key} — B value or C override.
/// Allowlist-validated (Phase 1 registry): A keys and unknown keys
/// are rejected in website scope.
pub async fn set_website_setting(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path((id, key)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    validate_setting_write(&key, SettingScope::Website)
        .map_err(|e| ApiError::bad(e.to_string()))?;
    if let Some(f) = gated_feature_for_key(&key)
        && !can_use(&held(&ctx), f)
    {
        return Err(ApiError::forbidden(format!(
            "Feature \"{f}\" is not included in your plan"
        )));
    }
    let mut value = body
        .get("value")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if value == "null" || value == "undefined" {
        value = String::new();
    }
    // Secret presence mask must never overwrite the stored secret.
    if is_secret_setting_key(&key) && value.is_empty() {
        return Ok(Json(json!({ "ok": true, "unchanged": true })));
    }
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "WebsiteSetting" (tenant_id, website_id, key, value, updated_at)
                   VALUES ($1::uuid, $2::uuid, $3, $4, now())
                   ON CONFLICT (tenant_id, website_id, key)
                   DO UPDATE SET value = EXCLUDED.value, updated_at = now()"#,
            )
            .bind(t)
            .bind(website_id)
            .bind(&key)
            .bind(&value)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({ "ok": true })))
}

/// DELETE /api/websites/{id}/settings/{key} — clear a C override
/// (or B value); resolution falls back to General/default.
pub async fn clear_website_setting(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path((id, key)): Path<(String, String)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    validate_setting_write(&key, SettingScope::Website)
        .map_err(|e| ApiError::bad(e.to_string()))?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"DELETE FROM "WebsiteSetting"
                   WHERE tenant_id = $1::uuid AND website_id = $2::uuid AND key = $3"#,
            )
            .bind(t)
            .bind(website_id)
            .bind(&key)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({ "ok": true })))
}

// ---- Phase 5 lifecycle (dark behind platform flag) ----
// Tenant-api enforces Owner/Admin here; platform re-checks the
// forwarded actor role and audits every mutation. Staff never
// see the controls (admin UI) and cannot call these routes.

async fn platform_call(
    tenant_id: Uuid,
    suffix: &str,
    method: reqwest::Method,
    body: Option<Value>,
    actor: Option<(&str, &str)>,
) -> Result<Value, ApiError> {
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if base.is_empty() || secret.is_empty() {
        return Err(ApiError(ecomate_core::error::HttpError::new(
            503,
            "EcoMate Website is not configured for this workspace \
             (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET)",
        )));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| {
            ApiError(ecomate_core::error::HttpError::new(
                502,
                "Platform websites request failed",
            ))
        })?;
    let mut req = client
        .request(
            method,
            format!(
                "{}/internal/tenants/{tenant_id}/websites{suffix}",
                base.trim_end_matches('/')
            ),
        )
        .header("x-platform-service-token", &secret);
    if let Some((user_id, role)) = actor {
        req = req
            .header("x-actor-user-id", user_id)
            .header("x-actor-role", role);
    }
    if let Some(body) = body {
        req = req
            .header("content-type", "application/json")
            .body(body.to_string());
    }
    let res = req.send().await.map_err(|_| {
        ApiError(ecomate_core::error::HttpError::new(
            502,
            "Platform websites request failed",
        ))
    })?;
    let status = res.status().as_u16();
    let parsed = res.json::<Value>().await.unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let message = parsed
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("Platform websites request failed ({status})"));
        return Err(ApiError(ecomate_core::error::HttpError::new(
            status, message,
        )));
    }
    Ok(parsed)
}

fn require_lifecycle_manager(
    user: &Option<Extension<AuthUser>>,
) -> Result<(String, &'static str), ApiError> {
    match user
        .as_ref()
        .map(|Extension(u)| (u.user_id.clone(), u.role))
    {
        Some((id, UserRole::Superadmin)) => Ok((id, "superadmin")),
        Some((id, UserRole::Admin)) => Ok((id, "admin")),
        _ => Err(ApiError::forbidden(
            "Only the owner or an admin may manage EcoMate Websites",
        )),
    }
}

/// GET /api/websites/entitlement — lifecycle state for the UI
/// (enabled:false while dark; controls stay hidden).
pub async fn website_entitlement(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let actor = user
        .as_ref()
        .map(|Extension(u)| (u.user_id.clone(), u.role.as_str().to_string()));
    let view = platform_call(
        t,
        "/entitlement",
        reqwest::Method::GET,
        None,
        actor
            .as_ref()
            .map(|(id, role)| (id.as_str(), role.as_str())),
    )
    .await?;
    Ok(Json(view))
}

/// POST /api/websites {name, slug} — add EcoMate Website.
pub async fn create_website(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let (id, role) = require_lifecycle_manager(&user)?;
    let view = platform_call(t, "", reqwest::Method::POST, Some(body), Some((&id, role))).await?;
    Ok(Json(view))
}

async fn website_action(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    website_id: String,
    action: &str,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let (id, role) = require_lifecycle_manager(&user)?;
    let website_id = parse_website_id(&website_id)?;
    let view = platform_call(
        t,
        &format!("/{website_id}/{action}"),
        reqwest::Method::POST,
        None,
        Some((&id, role)),
    )
    .await?;
    Ok(Json(view))
}

/// POST /api/websites/{id}/disable — public off, data kept.
pub async fn disable_website(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    website_action(ctx, user, id, "disable").await
}

/// POST /api/websites/{id}/enable
pub async fn enable_website(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    website_action(ctx, user, id, "enable").await
}

/// POST /api/websites/{id}/default
pub async fn default_website(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    website_action(ctx, user, id, "default").await
}

/// DELETE /api/websites/{id} {confirmSlug} — delete request
/// (confirmed soft-delete; order history kept).
pub async fn delete_website(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let (actor_id, role) = require_lifecycle_manager(&user)?;
    let website_id = parse_website_id(&id)?;
    let view = platform_call(
        t,
        &format!("/{website_id}"),
        reqwest::Method::DELETE,
        Some(body),
        Some((&actor_id, role)),
    )
    .await?;
    Ok(Json(view))
}

/// POST /api/websites/choose-survivors {websiteIds}
pub async fn choose_survivors(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let (id, role) = require_lifecycle_manager(&user)?;
    let view = platform_call(
        t,
        "/choose-survivors",
        reqwest::Method::POST,
        Some(body),
        Some((&id, role)),
    )
    .await?;
    Ok(Json(view))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod lifecycle_permission_tests {
    use super::*;

    #[test]
    fn staff_cannot_manage_websites() {
        // No AuthUser (staff/customer session shapes are covered
        // by role match): only Superadmin/Admin pass.
        assert!(require_lifecycle_manager(&None).is_err());
    }
}
