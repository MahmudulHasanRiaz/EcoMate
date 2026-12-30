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
    LAST_DELIVERY_RATE_MESSAGE, SettingScope, delivery_configured, is_delivery_setting_key,
    is_secret_setting_key, redact_secret_settings, validate_delivery_setting_value,
    validate_setting_write,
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
    // Theme documents have their own editor endpoint; never dump
    // draft/revision blobs through the generic settings surface.
    let mut website: BTreeMap<String, String> = website_rows
        .into_iter()
        .filter(|(k, _)| !k.starts_with("theme_document"))
        .collect();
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

/// Delivery override guard (Boss 2026-12-30): the website's
/// effective scope after the proposed set/clear must not lose
/// its last rate. `next_value` None = clear (fall back to
/// General). Mode writes must land on a configured mode; other
/// writes block only a configured -> unconfigured transition so
/// an already-unconfigured legacy store can still be repaired.
async fn guard_delivery_override(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    website_id: Uuid,
    key: &str,
    next_value: Option<&str>,
) -> Result<(), ApiError> {
    crate::shipping::lock_delivery_rate(conn, t)
        .await
        .map_err(ApiError)?;
    let state = crate::shipping::delivery_state(conn, t, true)
        .await
        .map_err(ApiError)?;
    let current = state
        .websites
        .iter()
        .find(|(id, _, _)| *id == website_id)
        .map(|(_, scope, _)| scope.clone())
        .unwrap_or_else(|| state.general.clone());
    let mut next = current.clone();
    let general_value = match key {
        "shipping_mode" => state.general.mode.clone(),
        "delivery_charge" => state.general.charge.clone(),
        "district_charges" => state.general.district_charges.clone(),
        _ => None,
    };
    let effective = next_value.map(str::to_string).or(general_value);
    match key {
        "shipping_mode" => next.mode = effective,
        "delivery_charge" => next.charge = effective,
        "district_charges" => next.district_charges = effective,
        _ => {}
    }
    let configured = |scope: &crate::shipping::DeliveryScope| {
        delivery_configured(
            scope.mode.as_deref(),
            scope.charge.as_deref(),
            scope.district_charges.as_deref(),
            state.active_options,
            state.active_custom_zones,
        )
    };
    let blocked = if key == "shipping_mode" && next_value.is_some() {
        !configured(&next)
    } else {
        configured(&current) && !configured(&next)
    };
    if blocked {
        return Err(ApiError::conflict(LAST_DELIVERY_RATE_MESSAGE));
    }
    Ok(())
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
    if key.starts_with("theme_document") {
        return Err(ApiError::bad(
            "theme documents are written through the builder endpoints",
        ));
    }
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
    if is_delivery_setting_key(&key) {
        value = value.trim().to_string();
        validate_delivery_setting_value(&key, &value).map_err(ApiError::bad)?;
    }
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            if is_delivery_setting_key(&key) {
                guard_delivery_override(conn, t, website_id, &key, Some(&value)).await?;
            }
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
            if is_delivery_setting_key(&key) {
                guard_delivery_override(conn, t, website_id, &key, None).await?;
            }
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
    actor: Option<&LifecycleActor>,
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
    if let Some(actor) = actor {
        req = req
            .header("x-actor-user-id", &actor.central_user_id)
            .header("x-actor-role", actor.role)
            .header("x-actor-email", &actor.email);
        // Header values are ASCII-only; a Bangla display name
        // would fail the request, email still identifies actor.
        if actor.name.is_ascii() && !actor.name.is_empty() {
            req = req.header("x-actor-name", &actor.name);
        }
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

fn lifecycle_flag(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("true" | "1" | "yes" | "on")
    )
}

/// Flag propagation guard: tenant-api and saas-api must agree.
/// Staging 2026-12-29: stack env true reached tenant-api only
/// (stale stack compose lacked the saas-api line), entitlement
/// silently reported enabled:false and the create button
/// vanished with no error. Mismatch now fails loud (503) so
/// the admin shows Retry instead of a missing control.
fn check_flag_propagation(view: &Value) -> Result<(), ApiError> {
    let tenant_on = lifecycle_flag(std::env::var("WEBSITE_LIFECYCLE_ENABLED").ok().as_deref());
    let platform_on = view.get("enabled").and_then(Value::as_bool) == Some(true);
    if tenant_on && !platform_on {
        return Err(ApiError(ecomate_core::error::HttpError::new(
            503,
            "WEBSITE_LIFECYCLE_ENABLED is on for tenant-api but              not propagated to saas-api; redeploy both services              from the same compose",
        )));
    }
    Ok(())
}

/// Actor forwarded to saas-api for audit. The id MUST be the
/// central (Better Auth) user id, never the tenant profile id:
/// platform AuditLog.actorId references PlatformUser (central
/// id invariant), so a tenant profile id FK-failed the whole
/// website-create tx (staging 2026-12-29).
struct LifecycleActor {
    central_user_id: String,
    role: &'static str,
    name: String,
    email: String,
}

fn require_lifecycle_manager(
    user: &Option<Extension<AuthUser>>,
) -> Result<LifecycleActor, ApiError> {
    let Some(Extension(u)) = user.as_ref() else {
        return Err(ApiError::forbidden(
            "Only the owner or an admin may manage EcoMate Websites",
        ));
    };
    let role = match u.role {
        UserRole::Superadmin => "superadmin",
        UserRole::Admin => "admin",
        _ => {
            return Err(ApiError::forbidden(
                "Only the owner or an admin may manage EcoMate Websites",
            ));
        }
    };
    Ok(LifecycleActor {
        central_user_id: u.central_user_id.clone(),
        role,
        name: format!("{} {}", u.first_name, u.last_name)
            .trim()
            .to_string(),
        email: u.email.clone(),
    })
}

/// GET /api/websites/entitlement — lifecycle state for the UI
/// (enabled:false while dark; controls stay hidden).
pub async fn website_entitlement(
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    let actor = user.as_ref().map(|Extension(u)| LifecycleActor {
        central_user_id: u.central_user_id.clone(),
        role: match u.role {
            UserRole::Superadmin => "superadmin",
            UserRole::Admin => "admin",
            _ => "staff",
        },
        name: format!("{} {}", u.first_name, u.last_name)
            .trim()
            .to_string(),
        email: u.email.clone(),
    });
    let view = platform_call(
        t,
        "/entitlement",
        reqwest::Method::GET,
        None,
        actor.as_ref(),
    )
    .await?;
    check_flag_propagation(&view)?;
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
    let actor = require_lifecycle_manager(&user)?;
    let view = platform_call(t, "", reqwest::Method::POST, Some(body), Some(&actor)).await?;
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
    let actor = require_lifecycle_manager(&user)?;
    let website_id = parse_website_id(&website_id)?;
    let view = platform_call(
        t,
        &format!("/{website_id}/{action}"),
        reqwest::Method::POST,
        None,
        Some(&actor),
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
    let actor = require_lifecycle_manager(&user)?;
    let website_id = parse_website_id(&id)?;
    let view = platform_call(
        t,
        &format!("/{website_id}"),
        reqwest::Method::DELETE,
        Some(body),
        Some(&actor),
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
    let actor = require_lifecycle_manager(&user)?;
    let view = platform_call(
        t,
        "/choose-survivors",
        reqwest::Method::POST,
        Some(body),
        Some(&actor),
    )
    .await?;
    Ok(Json(view))
}

// ── Theme/section builder (S1/S3/S4, dark/gated) ─────────────
// Draft/published/revisions are whole-blob WebsiteSetting rows
// (class B keys). Every write is validated by the Rust schema
// allowlist (ecomate-domain theme_document); unknown section /
// variant / setting / merchant code is rejected, never stored.
// Dark until THEME_BUILDER_ENABLED=1 on the tenant API
// (staging first, Boss review, then production).

fn theme_builder_enabled() -> bool {
    matches!(
        std::env::var("THEME_BUILDER_ENABLED")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes"
    )
}

fn require_theme_builder() -> Result<(), ApiError> {
    if theme_builder_enabled() {
        Ok(())
    } else {
        Err(ApiError(ecomate_core::error::HttpError::new(
            403,
            "EcoMate Website builder is not enabled yet",
        )))
    }
}

fn theme_error(status: u16, message: impl Into<String>) -> ApiError {
    ApiError(ecomate_core::error::HttpError::new(status, message.into()))
}

fn doc_revision(doc: &Value) -> u64 {
    doc.get("revision").and_then(Value::as_u64).unwrap_or(0)
}

fn parse_stored_doc(raw: Option<&String>) -> Option<Value> {
    raw.and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(|d| ecomate_domain::settings::validate_theme_document(d).is_ok())
}

/// Read the three theme rows (+ legacy homepage_sections for the
/// S1 migration default) for one website.
async fn load_theme_rows(
    s: &SettingsState,
    t: Uuid,
    website_id: Uuid,
) -> Result<BTreeMap<String, String>, ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT key, value FROM "WebsiteSetting"
                   WHERE tenant_id = $1::uuid AND website_id = $2::uuid
                     AND key IN ('theme_document', 'theme_document_draft',
                                 'theme_document_revisions', 'homepage_sections')"#,
            )
            .bind(t)
            .bind(website_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().collect())
        })
    })
    .await
}

/// Write theme rows in one tenant transaction (publish atomicity:
/// published + revisions + draft move together or not at all).
async fn store_theme_rows(
    s: &SettingsState,
    t: Uuid,
    website_id: Uuid,
    writes: Vec<(&'static str, Option<String>)>,
) -> Result<(), ApiError> {
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            for (key, value) in &writes {
                match value {
                    Some(value) => {
                        sqlx::query(
                            r#"INSERT INTO "WebsiteSetting" (tenant_id, website_id, key, value, updated_at)
                               VALUES ($1::uuid, $2::uuid, $3, $4, now())
                               ON CONFLICT (tenant_id, website_id, key)
                               DO UPDATE SET value = EXCLUDED.value, updated_at = now()"#,
                        )
                        .bind(t)
                        .bind(website_id)
                        .bind(key)
                        .bind(value)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    }
                    None => {
                        sqlx::query(
                            r#"DELETE FROM "WebsiteSetting"
                               WHERE tenant_id = $1::uuid AND website_id = $2::uuid AND key = $3"#,
                        )
                        .bind(t)
                        .bind(website_id)
                        .bind(key)
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                    }
                }
            }
            Ok::<_, ApiError>(())
        })
    })
    .await
}

fn revisions_of(rows: &BTreeMap<String, String>) -> Vec<Value> {
    rows.get(ecomate_domain::settings::THEME_DOCUMENT_REVISIONS_KEY)
        .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|d| ecomate_domain::settings::validate_theme_document(d).is_ok())
        .collect()
}

/// Push the outgoing published doc onto the revision stack (cap 5).
fn push_revision(rows: &BTreeMap<String, String>, outgoing: Option<Value>) -> String {
    let mut revisions = revisions_of(rows);
    if let Some(doc) = outgoing {
        revisions.insert(0, doc);
    }
    revisions.truncate(ecomate_domain::settings::MAX_REVISIONS);
    Value::Array(revisions).to_string()
}

/// Best-effort website-scoped cache purge after publish/rollback.
/// The storefront revalidate endpoint scopes tags per tenant +
/// website, so other websites are untouched. Unconfigured =
/// config's 60s revalidate bounds staleness; reported honestly.
/// Revalidate endpoint for theme publish. Compose wires only
/// STOREFRONT_INTERNAL_URL (the storefront base) into tenant-api;
/// reading a dedicated STOREFRONT_REVALIDATE_URL that nothing sets
/// made every publish purge report not-configured and the live
/// website served the previous template until the 60s config
/// revalidate. Derive the endpoint from the wired base, with the
/// explicit URL still winning when an operator sets it.
fn theme_revalidate_url(explicit: &str, internal_base: &str) -> Option<String> {
    let explicit = explicit.trim().trim_end_matches('/');
    if !explicit.is_empty() {
        return Some(explicit.to_string());
    }
    let base = internal_base.trim().trim_end_matches('/');
    if base.is_empty() {
        return None;
    }
    Some(format!("{base}/api/revalidate"))
}

async fn purge_theme_cache(t: Uuid, website_id: Uuid) -> &'static str {
    let url = theme_revalidate_url(
        &std::env::var("STOREFRONT_REVALIDATE_URL").unwrap_or_default(),
        &std::env::var("STOREFRONT_INTERNAL_URL").unwrap_or_default(),
    );
    let secret = std::env::var("REVALIDATION_SECRET").unwrap_or_default();
    let Some(url) = url else {
        return "not-configured";
    };
    if secret.is_empty() {
        return "not-configured";
    }
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(c) => c,
        Err(_) => return "failed",
    };
    let sent = client
        .post(url.as_str())
        .header("x-revalidation-secret", &secret)
        .json(&json!({
            "tenantId": t.to_string(),
            "websiteId": website_id.to_string(),
            "tags": ["config"],
        }))
        .send()
        .await;
    match sent {
        Ok(res) if res.status().is_success() => "sent",
        _ => "failed",
    }
}

/// Best-effort registry template sync after publish/rollback:
/// platform Website.templateId feeds host resolution + cache
/// identity and must not lag at create-time 'classic'. Failure
/// is reported in the response, never silent; the published
/// document still renders (storefront prefers it over header).
async fn sync_registry_template(t: Uuid, website_id: Uuid, doc: &Value) -> &'static str {
    let base = std::env::var("PLATFORM_API_URL").unwrap_or_default();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    if base.is_empty() || secret.is_empty() {
        return "not-configured";
    }
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    else {
        return "failed";
    };
    let sent = client
        .post(format!(
            "{}/internal/tenants/{t}/websites/{website_id}/template-sync",
            base.trim_end_matches('/')
        ))
        .header("x-platform-service-token", &secret)
        .json(&json!({
            "templateId": doc.get("templateId"),
            "templateVersion": doc.get("templateVersion"),
        }))
        .send()
        .await;
    match sent {
        Ok(res) if res.status().is_success() => "sent",
        _ => "failed",
    }
}

/// GET /api/websites/{id}/theme — editor state. Disabled gate
/// returns `{enabled:false}` so the admin hides the editor
/// entirely (config truth: absent = hidden, never locked).
pub async fn get_theme(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    if !theme_builder_enabled() {
        return Ok(Json(json!({ "enabled": false })));
    }
    let website_id = parse_website_id(&id)?;
    let rows = load_theme_rows(&s, t, website_id).await?;
    let published = parse_stored_doc(rows.get("theme_document"));
    let draft = parse_stored_doc(rows.get("theme_document_draft")).or_else(|| {
        // S1 dual-read migration: no draft yet -> derive one from
        // legacy homepage_sections (or the Classic default).
        let legacy = rows
            .get("homepage_sections")
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .unwrap_or_else(|| json!([]));
        Some(ecomate_domain::settings::migrate_homepage_sections(
            &legacy, "classic",
        ))
    });
    let revisions: Vec<Value> = revisions_of(&rows)
        .iter()
        .map(|d| {
            json!({
                "revision": doc_revision(d),
                "publishedAt": d.get("publishedAt"),
                "publishedBy": d.get("publishedBy"),
                "templateId": d.get("templateId"),
            })
        })
        .collect();
    Ok(Json(json!({
        "enabled": true,
        "draft": draft,
        "published": published,
        "revisions": revisions,
    })))
}

/// PUT /api/websites/{id}/theme/draft — autosave. Optimistic
/// concurrency: `baseRevision` must match the stored draft
/// revision (etag), else 409 and the editor warns + reloads.
pub async fn put_theme_draft(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_theme_builder()?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    let mut document = body
        .get("document")
        .cloned()
        .ok_or_else(|| ApiError::bad("document is required"))?;
    let base = body
        .get("baseRevision")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let rows = load_theme_rows(&s, t, website_id).await?;
    let current = parse_stored_doc(rows.get("theme_document_draft"))
        .map(|d| doc_revision(&d))
        .unwrap_or(0);
    if base != current {
        return Err(theme_error(
            409,
            format!("draft changed elsewhere (revision {current}); reload before saving"),
        ));
    }
    document["revision"] = json!(current + 1);
    ecomate_domain::settings::validate_theme_document(&document)
        .map_err(|errors| ApiError::bad(errors.join("; ")))?;
    store_theme_rows(
        &s,
        t,
        website_id,
        vec![(
            ecomate_domain::settings::THEME_DOCUMENT_DRAFT_KEY,
            Some(document.to_string()),
        )],
    )
    .await?;
    Ok(Json(json!({ "ok": true, "revision": current + 1 })))
}

/// POST /api/websites/{id}/theme/publish — atomic draft ->
/// published, outgoing published kept for rollback (5), then a
/// website-scoped cache purge. Owner/Admin only (writer gate).
pub async fn publish_theme(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_theme_builder()?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    let rows = load_theme_rows(&s, t, website_id).await?;
    let draft = parse_stored_doc(rows.get("theme_document_draft"))
        .ok_or_else(|| ApiError::bad("no valid draft to publish"))?;
    let base = body.get("baseRevision").and_then(Value::as_u64);
    if base.is_some_and(|b| b != doc_revision(&draft)) {
        return Err(theme_error(
            409,
            "draft changed elsewhere; reload before publishing",
        ));
    }
    ecomate_domain::settings::validate_theme_document(&draft)
        .map_err(|errors| ApiError::bad(errors.join("; ")))?;
    let mut published = draft.clone();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    published["publishedAt"] = json!(now.to_string());
    published["publishedBy"] = json!(
        user.as_ref()
            .map(|Extension(u)| u.user_id.clone())
            .unwrap_or_default()
    );
    let outgoing = parse_stored_doc(rows.get("theme_document"));
    store_theme_rows(
        &s,
        t,
        website_id,
        vec![
            (
                ecomate_domain::settings::THEME_DOCUMENT_KEY,
                Some(published.to_string()),
            ),
            (
                ecomate_domain::settings::THEME_DOCUMENT_REVISIONS_KEY,
                Some(push_revision(&rows, outgoing)),
            ),
        ],
    )
    .await?;
    let purge = purge_theme_cache(t, website_id).await;
    let registry_sync = sync_registry_template(t, website_id, &published).await;
    Ok(Json(json!({
        "ok": true,
        "registrySync": registry_sync,
        "revision": doc_revision(&published),
        "cacheTag": format!("t:{t}:w:{website_id}:config"),
        "purge": purge,
    })))
}

/// POST /api/websites/{id}/theme/discard — draft resets to the
/// published document (or clears when nothing is published).
pub async fn discard_theme_draft(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_theme_builder()?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    let rows = load_theme_rows(&s, t, website_id).await?;
    let published = parse_stored_doc(rows.get("theme_document"));
    store_theme_rows(
        &s,
        t,
        website_id,
        vec![(
            ecomate_domain::settings::THEME_DOCUMENT_DRAFT_KEY,
            published.map(|d| d.to_string()),
        )],
    )
    .await?;
    Ok(Json(json!({ "ok": true })))
}

/// POST /api/websites/{id}/theme/rollback — one-click restore
/// of a kept revision; the current published joins the stack,
/// so rollback itself is reversible.
pub async fn rollback_theme(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_theme_builder()?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    let target_revision = body
        .get("revision")
        .and_then(Value::as_u64)
        .ok_or_else(|| ApiError::bad("revision is required"))?;
    let rows = load_theme_rows(&s, t, website_id).await?;
    let target = revisions_of(&rows)
        .into_iter()
        .find(|d| doc_revision(d) == target_revision)
        .ok_or_else(|| theme_error(404, "revision not found"))?;
    let outgoing = parse_stored_doc(rows.get("theme_document"));
    store_theme_rows(
        &s,
        t,
        website_id,
        vec![
            (
                ecomate_domain::settings::THEME_DOCUMENT_KEY,
                Some(target.to_string()),
            ),
            (
                ecomate_domain::settings::THEME_DOCUMENT_DRAFT_KEY,
                Some(target.to_string()),
            ),
            (
                ecomate_domain::settings::THEME_DOCUMENT_REVISIONS_KEY,
                Some(push_revision(&rows, outgoing)),
            ),
        ],
    )
    .await?;
    let purge = purge_theme_cache(t, website_id).await;
    let registry_sync = sync_registry_template(t, website_id, &target).await;
    Ok(Json(
        json!({ "ok": true, "revision": target_revision, "purge": purge, "registrySync": registry_sync }),
    ))
}

fn preview_secret() -> String {
    let dedicated = std::env::var("THEME_PREVIEW_SECRET").unwrap_or_default();
    if dedicated.is_empty() {
        std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default()
    } else {
        dedicated
    }
}

/// GET /api/websites/{id}/theme/preview-token — signed, 1h,
/// bound to this website + draft revision. Preview is mandatory
/// before publish in the editor flow (Boss rule).
pub async fn theme_preview_token(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_theme_builder()?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    let secret = preview_secret();
    if secret.is_empty() {
        return Err(theme_error(
            503,
            "preview is not configured (THEME_PREVIEW_SECRET)",
        ));
    }
    let rows = load_theme_rows(&s, t, website_id).await?;
    let revision = parse_stored_doc(rows.get("theme_document_draft"))
        .map(|d| doc_revision(&d))
        .unwrap_or(0);
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() + 3600)
        .unwrap_or(0);
    let token = ecomate_domain::settings::sign_preview_token(
        &secret,
        &website_id.to_string(),
        revision,
        expires_at,
    );
    Ok(Json(json!({ "token": token, "expiresAt": expires_at })))
}

/// GET /api/websites/{id}/theme-preview?token= — public but
/// token-gated draft read for the storefront preview iframe
/// (same renderer, draft document, noindex at the page).
pub async fn theme_preview(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_theme_builder()?;
    let website_id = parse_website_id(&id)?;
    let secret = preview_secret();
    let token = query.get("token").cloned().unwrap_or_default();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Candidate gallery tokens verify in their own branch below.
    if !token.starts_with("tpl:")
        && (secret.is_empty()
            || ecomate_domain::settings::verify_preview_token(
                &secret,
                &website_id.to_string(),
                &token,
                now,
            )
            .is_none())
    {
        return Err(theme_error(403, "invalid or expired preview token"));
    }
    let rows = load_theme_rows(&s, t, website_id).await?;
    // Candidate template preview (gallery): token binds template
    // + version; the candidate document is computed, never
    // stored, so previewing cannot disturb the merchant draft.
    if let Some((template_id, version)) = ecomate_domain::settings::candidate_preview_target(&token)
    {
        if secret.is_empty()
            || ecomate_domain::settings::verify_candidate_preview_token(
                &secret,
                &website_id.to_string(),
                &template_id,
                &version,
                &token,
                now,
            )
            .is_none()
        {
            return Err(theme_error(403, "invalid or expired preview token"));
        }
        let current = parse_stored_doc(rows.get("theme_document_draft"))
            .or_else(|| parse_stored_doc(rows.get("theme_document")));
        let candidate =
            ecomate_domain::settings::candidate_document(current.as_ref(), &template_id, &version);
        return Ok(Json(json!({ "document": candidate })));
    }
    let draft = parse_stored_doc(rows.get("theme_document_draft"))
        .ok_or_else(|| theme_error(404, "no draft to preview"))?;
    Ok(Json(json!({ "document": draft })))
}

// ── Template gallery (T3/S6, same dark gate as the builder) ──
// Gallery lists PUBLISHED TemplateRelease versions only
// (platform state; draft/deprecated hidden, never locked).
// Preview is mandatory before apply and enforced here: apply
// requires the signed candidate-preview token issued for that
// exact template + version + draft revision. Apply writes the
// DRAFT only — never the published document, never the Website
// template column; the merchant publishes the draft themselves
// through the existing publish flow (preview gate included).

/// Published template versions from the platform release state.
async fn published_templates(t: Uuid) -> Result<Vec<Value>, ApiError> {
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
        .map_err(|_| theme_error(502, "Platform templates request failed"))?;
    let res = client
        .get(format!(
            "{}/internal/tenants/{t}/template-releases",
            base.trim_end_matches('/')
        ))
        .header("x-platform-service-token", &secret)
        .send()
        .await
        .map_err(|_| theme_error(502, "Platform templates request failed"))?;
    if !res.status().is_success() {
        return Err(theme_error(502, "Platform templates request failed"));
    }
    let parsed = res.json::<Value>().await.unwrap_or(Value::Null);
    Ok(parsed
        .get("templates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn doc_template(doc: &Option<Value>) -> Value {
    match doc {
        Some(d) => json!({
            "templateId": d.get("templateId"),
            "templateVersion": d.get("templateVersion"),
            "revision": doc_revision(d),
        }),
        None => Value::Null,
    }
}

/// Relation of a gallery entry to the published document:
/// current / update (same template, version policy applies) /
/// switch (different template; confirm like a major).
fn template_relation(
    published: &Option<Value>,
    template_id: &str,
    version: &str,
) -> (&'static str, ecomate_domain::settings::UpdatePolicy) {
    use ecomate_domain::settings::{UpdatePolicy, update_policy};
    let Some(doc) = published else {
        return ("switch", UpdatePolicy::ManualMajor);
    };
    let current_id = doc.get("templateId").and_then(Value::as_str).unwrap_or("");
    let current_version = doc
        .get("templateVersion")
        .and_then(Value::as_str)
        .unwrap_or("1.0.0");
    if current_id != template_id {
        ("switch", UpdatePolicy::ManualMajor)
    } else if current_version == version {
        ("current", UpdatePolicy::None)
    } else {
        ("update", update_policy(current_version, version))
    }
}

/// GET /api/websites/{id}/templates — gallery state. Gate off
/// returns `{enabled:false}` so the admin hides the gallery.
pub async fn list_templates(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    if !theme_builder_enabled() {
        return Ok(Json(json!({ "enabled": false })));
    }
    let website_id = parse_website_id(&id)?;
    let rows = load_theme_rows(&s, t, website_id).await?;
    let published = parse_stored_doc(rows.get("theme_document"));
    let draft = parse_stored_doc(rows.get("theme_document_draft"));
    let templates: Vec<Value> = published_templates(t)
        .await?
        .into_iter()
        .map(|mut entry| {
            let template_id = entry
                .get("templateId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let version = entry
                .get("version")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let (relation, policy) = template_relation(&published, &template_id, &version);
            entry["relation"] = json!(relation);
            entry["updatePolicy"] = json!(policy.as_str());
            entry["needsConfirm"] = json!(policy.needs_confirm());
            entry
        })
        .collect();
    Ok(Json(json!({
        "enabled": true,
        "templates": templates,
        "published": doc_template(&published),
        "draft": doc_template(&draft),
    })))
}

fn require_published(
    templates: &[Value],
    template_id: &str,
    version: &str,
) -> Result<(), ApiError> {
    let published = templates.iter().any(|entry| {
        entry.get("templateId").and_then(Value::as_str) == Some(template_id)
            && entry.get("version").and_then(Value::as_str) == Some(version)
    });
    if published {
        Ok(())
    } else {
        Err(theme_error(
            403,
            "template version is not published for tenants",
        ))
    }
}

/// POST /api/websites/{id}/theme/template-preview — signed
/// candidate preview (real storefront, candidate document,
/// existing draft untouched). Preview before apply is mandatory.
pub async fn template_preview_token(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_theme_builder()?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    let template_id = body
        .get("templateId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let version = body
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    require_published(&published_templates(t).await?, &template_id, &version)?;
    let secret = preview_secret();
    if secret.is_empty() {
        return Err(theme_error(
            503,
            "preview is not configured (THEME_PREVIEW_SECRET)",
        ));
    }
    let rows = load_theme_rows(&s, t, website_id).await?;
    let base_revision = parse_stored_doc(rows.get("theme_document_draft"))
        .map(|d| doc_revision(&d))
        .unwrap_or(0);
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() + 3600)
        .unwrap_or(0);
    let token = ecomate_domain::settings::sign_candidate_preview_token(
        &secret,
        &website_id.to_string(),
        &template_id,
        &version,
        base_revision,
        expires_at,
    );
    Ok(Json(json!({
        "token": token,
        "expiresAt": expires_at,
        "baseRevision": base_revision,
    })))
}

/// POST /api/websites/{id}/theme/apply-template — apply a
/// previewed template to the DRAFT only. Never publishes, never
/// touches the live website. Patch updates apply straight from
/// preview; minor/major/switch need `confirm: true`.
pub async fn apply_template(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    require_website_feature(&ctx)?;
    require_theme_builder()?;
    require_settings_writer(&user)?;
    let website_id = parse_website_id(&id)?;
    let template_id = body
        .get("templateId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let version = body
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    require_published(&published_templates(t).await?, &template_id, &version)?;
    let secret = preview_secret();
    let token = body
        .get("previewToken")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let base_revision = ecomate_domain::settings::verify_candidate_preview_token(
        &secret,
        &website_id.to_string(),
        &template_id,
        &version,
        token,
        now,
    )
    .ok_or_else(|| theme_error(403, "preview this template before applying it"))?;
    let rows = load_theme_rows(&s, t, website_id).await?;
    let draft = parse_stored_doc(rows.get("theme_document_draft"));
    let published = parse_stored_doc(rows.get("theme_document"));
    let current_revision = draft.as_ref().map(doc_revision).unwrap_or(0);
    if base_revision != current_revision {
        return Err(theme_error(
            409,
            "draft changed since preview; preview again before applying",
        ));
    }
    let (_, policy) = template_relation(&published, &template_id, &version);
    if policy.needs_confirm() && body.get("confirm").and_then(Value::as_bool) != Some(true) {
        return Err(theme_error(
            400,
            "confirm the template change before applying",
        ));
    }
    let mut candidate = ecomate_domain::settings::candidate_document(
        draft.as_ref().or(published.as_ref()),
        &template_id,
        &version,
    );
    candidate["revision"] = json!(current_revision + 1);
    ecomate_domain::settings::validate_theme_document(&candidate)
        .map_err(|errors| ApiError::bad(errors.join("; ")))?;
    store_theme_rows(
        &s,
        t,
        website_id,
        vec![(
            ecomate_domain::settings::THEME_DOCUMENT_DRAFT_KEY,
            Some(candidate.to_string()),
        )],
    )
    .await?;
    Ok(Json(json!({
        "ok": true,
        "appliedTo": "draft",
        "templateId": template_id,
        "templateVersion": version,
        "revision": current_revision + 1,
        "updatePolicy": policy.as_str(),
    })))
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

    #[test]
    fn theme_purge_url_derives_from_wired_internal_base() {
        // Compose sets STOREFRONT_INTERNAL_URL only — publish purge
        // must still reach the storefront revalidate endpoint.
        assert_eq!(
            theme_revalidate_url("", "http://staging-tenant-storefront:3000"),
            Some("http://staging-tenant-storefront:3000/api/revalidate".to_string())
        );
        assert_eq!(
            theme_revalidate_url("https://x.example/api/revalidate/", "http://internal:3000"),
            Some("https://x.example/api/revalidate".to_string())
        );
        assert_eq!(theme_revalidate_url("", ""), None);
        assert_eq!(theme_revalidate_url("  ", " / "), None);
    }

    #[test]
    fn lifecycle_flag_values() {
        assert!(lifecycle_flag(Some("true")));
        assert!(lifecycle_flag(Some(" ON ")));
        assert!(!lifecycle_flag(Some("false")));
        assert!(!lifecycle_flag(None));
    }
}
