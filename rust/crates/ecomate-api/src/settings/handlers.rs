//! Settings handlers (wave 13 SQL legs). Secret masking preserved:
//! presence-only reads, write-only secret writes, cipher seam for
//! AES-256-GCM legs (None = honest 501, never plaintext).
use super::dto::*;
use super::handlers_storefront_helpers::validate_canonical_domain;
use super::repo;
use crate::guard::{AuthUser, UserRole, can_use};
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::settings::{
    LAST_DELIVERY_RATE_MESSAGE, MASKED_CLIENT_SECRET, SMTP_PASS_MASK, SettingFamilyEntitlements,
    delivery_configured, is_delivery_setting_key, is_secret_setting_key, redact_secret_settings,
    should_persist_setting, strip_unentitled_families, validate_block_minimum,
    validate_delivery_setting_value, validate_wp_mode,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

/// AES-256-GCM secret cipher seam (Node EncryptionService /
/// auth-settings ivHex:tagHex:cipherHex). None until wired.
pub trait SecretCipher: Send + Sync {
    fn encrypt(&self, plain: &str) -> Result<String, String>;
    fn decrypt(&self, blob: &str) -> Result<String, String>;
    fn is_configured(&self) -> bool;
}
#[derive(Clone)]
pub struct SettingsState {
    pub db: Arc<DbPool>,
    pub cipher: Option<Arc<dyn SecretCipher>>,
}
pub(super) fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::forbidden("Tenant context required"))
}
pub(super) fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
pub(super) fn rw() -> TxOptions {
    TxOptions::default()
}
pub(super) fn held(ctx: &Option<Extension<TenantContext>>) -> HashSet<String> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.record.features.clone())
        .unwrap_or_default()
        .into_iter()
        .collect()
}
fn role(user: &Option<Extension<AuthUser>>) -> Option<UserRole> {
    user.as_ref().map(|Extension(u)| u.role)
}

// ---- system-settings ----
pub async fn get_all(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let h = held(&ctx);
    // Presence-only: secret values never selected.
    let rows: Vec<(String, Option<String>)> = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let r: Vec<(String, Option<String>)> = sqlx::query_as(
            r#"SELECT key, CASE WHEN key ~* '(secret|password|passwd|_pass$|access_token|api_key|private_key|credential)'
                 AND key <> 'smtp_pass' THEN NULL ELSE value END
               FROM "SystemSetting" WHERE tenant_id = $1::uuid ORDER BY key"#)
            .bind(t).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r)
    })).await?;
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for (k, v) in rows {
        // MFA policy is read via its own endpoint, not the
        // generic settings dump.
        if k == "mfa_policy" {
            continue;
        }
        match v {
            Some(val) => {
                map.insert(k, val);
            }
            None => {
                map.insert(format!("{k}_set"), "true".into());
                map.insert(k, String::new());
            }
        }
    }
    if map.get("smtp_pass").is_some_and(|v| !v.is_empty()) {
        map.insert("smtp_pass".into(), SMTP_PASS_MASK.into());
    }
    redact_secret_settings(&mut map);
    strip_unentitled_families(
        &mut map,
        SettingFamilyEntitlements {
            smtp_server: can_use(&h, "smtp_server"),
            s3_storage: can_use(&h, "s3_storage"),
            admin_price_tags: can_use(&h, "admin_price_tags"),
        },
    );
    strip_unentitled_tracking(&mut map, &h);
    // Centralized groups: secrets masked server-side (previously
    // destination tokens left raw in this dump), unentitled
    // platforms removed entirely.
    if let Some(raw) = map.get("tracking_groups").cloned() {
        let mut doc: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
        if let Some(obj) = doc.as_object_mut() {
            obj.retain(|platform, _| {
                ecomate_domain::tracking::groups::is_platform(platform)
                    && can_use(&h, ecomate_domain::tracking::groups::feature_key(platform))
            });
        }
        map.insert(
            "tracking_groups".into(),
            ecomate_domain::tracking::groups::masked(&doc).to_string(),
        );
    }
    if let Some(raw) = map.get("tracking_meta_destinations").cloned()
        && let Ok(Value::Array(mut items)) = serde_json::from_str::<Value>(&raw)
    {
        for item in &mut items {
            let present = item["accessToken"].as_str().is_some_and(|v| !v.is_empty());
            item["accessToken"] = json!("");
            item["hasAccessToken"] = json!(present);
        }
        map.insert(
            "tracking_meta_destinations".into(),
            Value::Array(items).to_string(),
        );
    }
    Ok(Json(json!(map)))
}

/// Catalogue micro gating a generic settings key, if any.
pub(super) fn gated_feature_for_key(key: &str) -> Option<&'static str> {
    if key.starts_with("smtp_") {
        Some("smtp_server")
    } else if key.starts_with("storage_") {
        Some("s3_storage")
    } else if key.starts_with("tracking_meta") || key.starts_with("meta_pixel") {
        Some("integration_meta")
    } else if key.starts_with("tracking_tiktok") || key.starts_with("tiktok_pixel") {
        Some("integration_tiktok")
    } else if key.starts_with("tracking_ga4") {
        Some("integration_ga4")
    } else if key.starts_with("tracking_clarity") {
        Some("integration_clarity")
    } else if key.starts_with("tracking_google_ads") || key.starts_with("google_ads") {
        Some("integration_google_ads")
    } else if matches!(
        key,
        "tracking_send_pos_orders"
            | "tracking_send_manual_orders"
            | "tracking_send_incomplete_conversion_orders"
    ) {
        // Offline-order conversion sending (offline_conversion).
        Some("offline_conversion")
    } else if key == "price_label" {
        Some("admin_price_tags")
    } else {
        None
    }
}

/// Hide tracking/integration keys whose micro is not held from
/// the generic settings dump (clarity precedent, now every
/// platform + offline_conversion), so inaccessible options
/// never render.
pub(super) fn strip_unentitled_tracking(
    map: &mut BTreeMap<String, String>,
    held: &HashSet<String>,
) {
    map.retain(|k, _| match gated_feature_for_key(k) {
        Some(
            f @ ("integration_meta"
            | "integration_tiktok"
            | "integration_ga4"
            | "integration_clarity"
            | "integration_google_ads"
            | "offline_conversion"),
        ) => can_use(held, f),
        _ => true,
    });
}

pub async fn set_key(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if key.trim().is_empty() {
        return Err(ApiError::bad("key must be a non-empty string"));
    }
    // MFA policy has its own owner-gated endpoint; the generic
    // key writer must never bypass it.
    if key == "mfa_policy" {
        return Err(ApiError::forbidden(
            "MFA policy is managed via /api/settings/mfa-policy",
        ));
    }
    // Theme document is class B (website-only): a tenant-level
    // row restyles every unresolved/default host. It is written
    // only via the per-website theme publish path.
    if key == "theme_document" {
        return Err(ApiError::forbidden(
            "Theme document is per-website; publish it from the website theme editor",
        ));
    }
    let r = role(&user);
    let admin = matches!(r, Some(UserRole::Superadmin | UserRole::Admin));
    if key == "default_variant_selected" && !admin {
        return Err(ApiError::forbidden(
            "Only admins may change the default variant selection setting",
        ));
    }
    if key.starts_with("payments.") && !admin {
        return Err(ApiError::forbidden(
            "Only admins may change payment settings",
        ));
    }
    if key == "canonical_domain" && r != Some(UserRole::Superadmin) {
        return Err(ApiError::forbidden(
            "Only superadmins may change the canonical domain",
        ));
    }
    let mut value = body
        .get("value")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if value == "null" || value == "undefined" {
        value = String::new();
    }
    // Node parity: strict validation + normalisation on save, so
    // the stored field always equals the in-effect domain (an
    // unvalidated raw value could be silently ignored by
    // resolve_canonical while the card claimed "(saved)").
    if key == "canonical_domain" {
        value = validate_canonical_domain(&value).map_err(ApiError::bad)?;
    }
    // Turning an offline-conversion switch OFF stays allowed
    // without the micro (downgrade path, source-policy parity);
    // turning it on requires offline_conversion.
    let disabling_offline =
        gated_feature_for_key(&key) == Some("offline_conversion") && value != "true";
    if let Some(f) = gated_feature_for_key(&key)
        && !disabling_offline
        && !can_use(&held(&ctx), f)
    {
        return Err(ApiError::forbidden(format!(
            "Feature \"{f}\" is not included in your plan"
        )));
    }
    // Centralized groups: validated, limit-enforced, secrets
    // merged server-side — the generic writer must not bypass it.
    if key == "tracking_groups" {
        let incoming: Value = serde_json::from_str(&value)
            .map_err(|_| ApiError::bad("tracking_groups must be a JSON object"))?;
        let masked = crate::tracking::handlers_groups::save_groups(&s.db, t, &ctx, &incoming)
            .await
            .map_err(|e| ApiError(e.0))?;
        return Ok(Json(json!({"key": key, "value": masked.to_string()})));
    }
    // Delivery keys (Boss 2026-12-30): value validation + last-rate
    // guard in one locked tx. Free delivery is an explicit 0; the
    // rate cannot be cleared, and a mode/district change may not
    // leave any affected store (General or a website without its
    // own override) without a rate.
    if is_delivery_setting_key(&key) {
        value = value.trim().to_string();
        validate_delivery_setting_value(&key, &value).map_err(ApiError::bad)?;
        let (k, v) = (key.clone(), value.clone());
        with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                crate::shipping::lock_delivery_rate(conn, t)
                    .await
                    .map_err(ApiError)?;
                let state =
                    crate::shipping::delivery_state(conn, t, crate::website_commerce::enabled())
                        .await
                        .map_err(ApiError)?;
                // Proposed General scope; website scopes keep their
                // own override for this key, so only scopes whose
                // effective value actually changes are re-checked.
                let apply = |scope: &crate::shipping::DeliveryScope| {
                    let mut next = scope.clone();
                    match k.as_str() {
                        "shipping_mode" => next.mode = Some(v.clone()),
                        "delivery_charge" => next.charge = Some(v.clone()),
                        "district_charges" => next.district_charges = Some(v.clone()),
                        _ => {}
                    }
                    next
                };
                let configured = |scope: &crate::shipping::DeliveryScope| {
                    delivery_configured(
                        scope.mode.as_deref(),
                        scope.charge.as_deref(),
                        scope.district_charges.as_deref(),
                        state.active_options,
                        state.active_custom_zones,
                    )
                };
                // General always changes. A website scope changes
                // only where it has no override of its own for
                // this key.
                let general_next = apply(&state.general);
                let mut blocked = match k.as_str() {
                    // Switching mode must land on a configured mode.
                    "shipping_mode" => !configured(&general_next),
                    // Emptying the district map must not strand a
                    // store that was configured through it.
                    "district_charges" => configured(&state.general) && !configured(&general_next),
                    _ => false,
                };
                if !blocked && matches!(k.as_str(), "shipping_mode" | "district_charges") {
                    for (_, scope, overridden) in &state.websites {
                        if overridden.iter().any(|key| key == &k) {
                            continue;
                        }
                        let next = apply(scope);
                        let scope_blocked = if k == "shipping_mode" {
                            !configured(&next)
                        } else {
                            configured(scope) && !configured(&next)
                        };
                        if scope_blocked {
                            blocked = true;
                            break;
                        }
                    }
                }
                if blocked {
                    return Err(ApiError::conflict(LAST_DELIVERY_RATE_MESSAGE));
                }
                repo::upsert_setting(conn, t, &k, &v).await
            })
        })
        .await?;
        return Ok(Json(json!({"key": key, "value": value})));
    }
    // Legacy destinations: empty token keeps the stored token for
    // the same immutable id (masked reads round-trip safely).
    if key == "tracking_meta_destinations" {
        value = merge_destination_tokens(&s, t, &value).await;
    }
    // Empty/mask secret submission keeps stored (never wipe credential).
    if should_persist_setting(&key, &value) {
        let (k, v) = (key.clone(), value.clone());
        with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move { repo::upsert_setting(conn, t, &k, &v).await })
        })
        .await?;
    }
    let response = if is_secret_setting_key(&key) && !value.is_empty() {
        String::new()
    } else {
        value
    };
    Ok(Json(json!({"key": key, "value": response})))
}

async fn merge_destination_tokens(s: &SettingsState, t: Uuid, raw: &str) -> String {
    let Ok(Value::Array(mut items)) = serde_json::from_str::<Value>(raw) else {
        return raw.to_string();
    };
    let stored: Option<String> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Option<(String,)> = sqlx::query_as(
                r#"SELECT value FROM "SystemSetting"
                   WHERE tenant_id = $1::uuid AND key = 'tracking_meta_destinations'"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await
    .ok()
    .flatten();
    if let Some(stored) = stored
        && let Ok(Value::Array(prev)) = serde_json::from_str::<Value>(&stored)
    {
        for item in &mut items {
            if item["accessToken"].as_str().unwrap_or("").is_empty()
                && let Some(old) = prev.iter().find(|p| p["id"] == item["id"])
                && let Some(tok) = old["accessToken"].as_str().filter(|v| !v.is_empty())
            {
                item["accessToken"] = json!(tok);
            }
        }
    }
    Value::Array(items).to_string()
}

pub async fn inventory_enabled(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let v: Option<String> = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let r: Option<(String,)> = sqlx::query_as(
            r#"SELECT value FROM "SystemSetting" WHERE tenant_id = $1::uuid AND key = 'inventory_enabled'"#)
            .bind(t).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r.map(|x| x.0))
    })).await?;
    Ok(Json(json!({"enabled": v.as_deref() == Some("true")})))
}

const SMTP_KEYS: [&str; 6] = [
    "smtp_host",
    "smtp_port",
    "smtp_user",
    "smtp_pass",
    "smtp_from_email",
    "smtp_from_name",
];
pub async fn get_smtp_legacy(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows: Vec<(String, Option<String>)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(String, Option<String>)> = sqlx::query_as(
                r#"SELECT key, CASE WHEN key = 'smtp_pass' THEN NULL ELSE value END
               FROM "SystemSetting" WHERE tenant_id = $1::uuid AND key = ANY($2)"#,
            )
            .bind(t)
            .bind(SMTP_KEYS.iter().map(|k| k.to_string()).collect::<Vec<_>>())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    let mut map = Map::new();
    for k in SMTP_KEYS {
        map.insert(k.into(), json!(""));
    }
    for (k, v) in rows {
        if k == "smtp_pass" {
            map.insert(k, json!(SMTP_PASS_MASK));
        } else if let Some(val) = v {
            map.insert(k, json!(val));
        }
    }
    Ok(Json(Value::Object(map)))
}
pub async fn put_smtp_legacy(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let entries: Vec<(String, String)> = SMTP_KEYS
        .iter()
        .filter_map(|k| {
            body.get(*k)
                .and_then(Value::as_str)
                .map(|v| (k.to_string(), v.to_string()))
        })
        .collect();
    if entries.is_empty() {
        return Err(ApiError::bad(
            "At least one valid SMTP field must be provided",
        ));
    }
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            for (k, v) in &entries {
                if should_persist_setting(k, v) {
                    repo::upsert_setting(conn, t, k, v).await?;
                }
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"success": true})))
}
fn smtp_test_recipient(
    dto: &SmtpTestDto,
    user: &Option<Extension<AuthUser>>,
) -> Result<String, ApiError> {
    // Node: explicit `to`, else the signed-in user's email.
    dto.to
        .as_deref()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(str::to_string)
        .or_else(|| {
            user.as_ref()
                .map(|Extension(u)| u.email.trim().to_string())
                .filter(|x| !x.is_empty())
        })
        .ok_or_else(|| {
            ApiError::bad(
                "No recipient for the test email — pass \"to\" or sign in with an email address",
            )
        })
}

fn smtp_test_mail(to: &str) -> crate::mail::TenantMail {
    crate::mail::TenantMail {
        to: to.to_string(),
        subject: "EcoMate SMTP test email".into(),
        html: Some(
            "<p>Hi,</p><p>This is a test email from your EcoMate workspace. \
             If you received it, SMTP delivery is working.</p>"
                .into(),
        ),
        text: Some(
            "Hi,\n\nThis is a test email from your EcoMate workspace. \
             If you received it, SMTP delivery is working."
                .into(),
        ),
        reply_to: None,
    }
}

/// POST /api/settings/smtp/test (SmtpConfig: SAAS relay or BYO
/// direct, wave 28 mail dispatch).
pub async fn smtp_test(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(dto): Json<SmtpTestDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let to = smtp_test_recipient(&dto, &user)?;
    let reference = format!("smtp-test-{}", Uuid::new_v4());
    crate::mail::send_tenant_email(&s.db, t, &smtp_test_mail(&to), &reference)
        .await
        .map_err(ApiError)?;
    Ok(Json(json!({"success": true, "to": to})))
}

/// POST /api/system-settings/smtp/test (legacy smtp_* keys).
pub async fn smtp_test_legacy(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(dto): Json<SmtpTestDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let to = smtp_test_recipient(&dto, &user)?;
    crate::mail::send_legacy_smtp_email(&s.db, t, &smtp_test_mail(&to))
        .await
        .map_err(ApiError)?;
    Ok(Json(json!({"success": true, "to": to})))
}

// ---- user settings (own-scoped) ----
async fn user_settings(s: &SettingsState, t: Uuid, user_id: &str) -> Result<Value, ApiError> {
    let uid = user_id.to_string();
    with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        sqlx::query(r#"INSERT INTO "UserSettings" (tenant_id, id, "userId", "createdAt", "updatedAt")
            VALUES ($1::uuid, $2, $3, now(), now()) ON CONFLICT DO NOTHING"#)
            .bind(t).bind(Uuid::new_v4().to_string()).bind(&uid)
            .execute(&mut *conn).await.map_err(repo::db_err)?;
        let row: Option<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('username',username,'email',email,'bio',bio,'urls',urls,
              'accountName',"accountName",'accountDob',"accountDob",'accountLanguage',"accountLanguage",
              'theme',theme,'font',font,'notificationType',"notificationType",
              'notificationMobile',"notificationMobile",
              'notificationCommunicationEmail',"notificationCommunicationEmail",
              'notificationSocialEmail',"notificationSocialEmail",
              'notificationMarketingEmail',"notificationMarketingEmail",
              'notificationSecurityEmail',"notificationSecurityEmail",'displayItems',"displayItems")
              FROM "UserSettings" WHERE tenant_id = $1::uuid AND "userId" = $2"#)
            .bind(t).bind(&uid).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        let st = row.map(|r| r.0).unwrap_or_else(|| json!({}));
        let acct: Option<(Option<String>, Option<String>)> = sqlx::query_as(
            r#"SELECT username, email FROM "User" WHERE tenant_id = $1::uuid AND id = $2"#)
            .bind(t).bind(&uid).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        let parse_list = |v: &Value| -> Value {
            v.as_str().and_then(|x| serde_json::from_str(x).ok()).unwrap_or_else(|| json!([]))
        };
        Ok::<_, ApiError>(json!({
          "profile": {"username": st["username"].clone().as_str().map(|x| json!(x))
              .or_else(|| acct.as_ref().and_then(|a| a.0.clone()).map(|x| json!(x))).unwrap_or(Value::Null),
            "email": st["email"].clone().as_str().map(|x| json!(x))
              .or_else(|| acct.as_ref().and_then(|a| a.1.clone()).map(|x| json!(x))).unwrap_or(Value::Null),
            "bio": st["bio"], "urls": parse_list(&st["urls"])},
          "account": {"name": st["accountName"], "dob": st["accountDob"], "language": st["accountLanguage"]},
          "appearance": {"theme": st["theme"], "font": st["font"]},
          "notifications": {"type": st["notificationType"], "mobile": st["notificationMobile"],
            "communication_emails": st["notificationCommunicationEmail"],
            "social_emails": st["notificationSocialEmail"],
            "marketing_emails": st["notificationMarketingEmail"],
            "security_emails": st["notificationSecurityEmail"]},
          "display": {"items": parse_list(&st["displayItems"])}
        }))
    })).await
}
fn actor(user: &Option<Extension<AuthUser>>) -> Result<String, ApiError> {
    user.as_ref()
        .map(|Extension(u)| u.user_id.clone())
        .ok_or_else(|| ApiError::forbidden("Authentication required"))
}
pub async fn get_user_settings(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
) -> HandlerResult {
    Ok(Json(
        user_settings(&s, tenant(&ctx)?, &actor(&user)?).await?,
    ))
}
async fn update_user(
    s: SettingsState,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    cols: Vec<(&'static str, Value)>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let uid = actor(&user)?;
    if !cols.is_empty() {
        let uid2 = uid.clone();
        with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
            sqlx::query(r#"INSERT INTO "UserSettings" (tenant_id, id, "userId", "createdAt", "updatedAt")
                VALUES ($1::uuid, $2, $3, now(), now()) ON CONFLICT DO NOTHING"#)
                .bind(t).bind(Uuid::new_v4().to_string()).bind(&uid2)
                .execute(&mut *conn).await.map_err(repo::db_err)?;
            for (col, val) in &cols {
                let sql = format!(r#"UPDATE "UserSettings" SET "{col}" = $3, "updatedAt" = now()
                    WHERE tenant_id = $1::uuid AND "userId" = $2"#);
                let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(t).bind(&uid2);
                q = match val { Value::Bool(b) => q.bind(*b), Value::Null => q.bind(Option::<String>::None),
                    _ => q.bind(val.as_str().unwrap_or_default().to_string()) };
                q.execute(&mut *conn).await.map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(())
        })).await?;
    }
    Ok(Json(user_settings(&s, t, &uid).await?))
}
fn pick(body: &Map<String, Value>, pairs: &[(&str, &'static str)]) -> Vec<(&'static str, Value)> {
    pairs
        .iter()
        .filter_map(|(k, col)| body.get(*k).map(|v| (*col, v.clone())))
        .collect()
}
pub async fn put_profile(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let mut cols = pick(
        &b,
        &[("username", "username"), ("email", "email"), ("bio", "bio")],
    );
    if let Some(u) = b.get("urls") {
        cols.push(("urls", json!(u.to_string())));
    }
    update_user(s, ctx, user, cols).await
}
pub async fn put_account(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    update_user(
        s,
        ctx,
        user,
        pick(
            &b,
            &[
                ("name", "accountName"),
                ("dob", "accountDob"),
                ("language", "accountLanguage"),
            ],
        ),
    )
    .await
}
pub async fn put_appearance(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    update_user(
        s,
        ctx,
        user,
        pick(&b, &[("theme", "theme"), ("font", "font")]),
    )
    .await
}
pub async fn put_notifications(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    update_user(
        s,
        ctx,
        user,
        pick(
            &b,
            &[
                ("type", "notificationType"),
                ("mobile", "notificationMobile"),
                ("communication_emails", "notificationCommunicationEmail"),
                ("social_emails", "notificationSocialEmail"),
                ("marketing_emails", "notificationMarketingEmail"),
                ("security_emails", "notificationSecurityEmail"),
            ],
        ),
    )
    .await
}
pub async fn put_display(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let cols = b
        .get("items")
        .map(|i| vec![("displayItems", json!(i.to_string()))])
        .unwrap_or_default();
    update_user(s, ctx, user, cols).await
}

// ---- smtp-settings (SmtpConfig) ----
type SmtpRow = (
    String,
    bool,
    Option<String>,
    Option<i32>,
    Option<String>,
    bool,
    String,
    Option<String>,
    Option<String>,
);
async fn smtp_row(s: &SettingsState, t: Uuid) -> Result<SmtpRow, ApiError> {
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "SmtpConfig" (tenant_id, id, mode, enabled, encryption, "updatedAt")
            VALUES ($1::uuid, $2, 'SAAS'::"SmtpMode", true, 'STARTTLS'::"SmtpEncryption", now())
            ON CONFLICT (tenant_id) DO NOTHING"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let r: SmtpRow = sqlx::query_as(
                r#"SELECT mode::text, enabled, host, port, username,
               ("passwordEncrypted" IS NOT NULL), encryption::text, "fromEmail", "fromName"
               FROM "SmtpConfig" WHERE tenant_id = $1::uuid"#,
            )
            .bind(t)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await
}
fn smtp_public(r: &SmtpRow) -> Value {
    json!({"mode": r.0, "enabled": r.1, "host": r.2, "port": r.3, "username": r.4,
           "hasPassword": r.5, "encryption": r.6, "fromEmail": r.7, "fromName": r.8})
}
pub async fn get_smtp(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let mut v = smtp_public(&smtp_row(&s, tenant(&ctx)?).await?);
    // Balance is a platform proxy seam; absent = Node best-effort shape.
    v["balance"] = Value::Null;
    v["balanceError"] = json!("Email balance is temporarily unavailable");
    Ok(Json(v))
}
pub async fn put_smtp(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let cur = smtp_row(&s, t).await?;
    let mode = b
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or(&cur.0)
        .to_string();
    let conn_changed = ["host", "port", "username", "password", "encryption"]
        .iter()
        .any(|k| b.contains_key(*k));
    if mode == "BYO" && (cur.0 != "BYO" || conn_changed) {
        // Live verify gate + password encryption need seams.
        return Err(ApiError::not_impl(
            "BYO SMTP switch needs verify-transport + cipher seams (wave 13)",
        ));
    }
    let mut pw_enc: Option<Option<String>> = None;
    if let Some(p) = b.get("password").and_then(Value::as_str) {
        if p.is_empty() {
            pw_enc = Some(None);
        } else {
            let cipher = s
                .cipher
                .as_ref()
                .filter(|c| c.is_configured())
                .ok_or_else(|| {
                    ApiError::bad(
                        "Cannot store an SMTP password: APP_ENCRYPTION_KEY is not configured",
                    )
                })?;
            pw_enc = Some(Some(cipher.encrypt(p).map_err(ApiError::bad)?));
        }
    }
    let get_s = |k: &str, cur: &Option<String>| match b.get(k) {
        Some(Value::String(v)) => {
            let v = v.trim();
            if v.is_empty() {
                None
            } else {
                Some(v.to_string())
            }
        }
        Some(_) => None,
        None => cur.clone(),
    };
    let next = (
        mode,
        b.get("enabled").and_then(Value::as_bool).unwrap_or(cur.1),
        get_s("host", &cur.2),
        b.get("port")
            .and_then(Value::as_i64)
            .map(|p| p as i32)
            .or(cur.3),
        get_s("username", &cur.4),
        b.get("encryption")
            .and_then(Value::as_str)
            .unwrap_or(&cur.6)
            .to_string(),
        get_s("fromEmail", &cur.7),
        get_s("fromName", &cur.8),
    );
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "SmtpConfig" SET mode = $2::"SmtpMode", enabled = $3, host = $4,
            port = $5, username = $6, encryption = $7::"SmtpEncryption",
            "fromEmail" = $8, "fromName" = $9,
            "passwordEncrypted" = CASE WHEN $10 THEN $11 ELSE "passwordEncrypted" END,
            "updatedAt" = now() WHERE tenant_id = $1::uuid"#,
            )
            .bind(t)
            .bind(&next.0)
            .bind(next.1)
            .bind(&next.2)
            .bind(next.3)
            .bind(&next.4)
            .bind(&next.5)
            .bind(&next.6)
            .bind(&next.7)
            .bind(pw_enc.is_some())
            .bind(pw_enc.clone().flatten())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(smtp_public(&smtp_row(&s, t).await?)))
}

// ---- auth-settings ----
pub async fn get_auth_settings(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows: Vec<(String, String, bool, String, bool, Value, Value)> =
        with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, "providerName", "isEnabled", COALESCE("clientId",''),
                   ("clientSecret" IS NOT NULL AND "clientSecret" <> ''),
                   to_jsonb("createdAt"), to_jsonb("updatedAt")
                   FROM "auth_settings" WHERE tenant_id = $1::uuid ORDER BY "providerName""#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r)
            })
        })
        .await?;
    let mut out = Vec::new();
    for (id, provider, enabled, client_id_enc, has_secret, created, updated) in rows {
        let client_id = if client_id_enc.is_empty() {
            String::new()
        } else {
            s.cipher
                .as_ref()
                .ok_or_else(|| {
                    ApiError::not_impl("auth-settings decrypt needs cipher seam (wave 13)")
                })?
                .decrypt(&client_id_enc)
                .map_err(ApiError::bad)?
        };
        out.push(
            json!({"tenantId": t.to_string(), "id": id, "providerName": provider,
            "isEnabled": enabled, "clientId": client_id,
            "clientSecret": if has_secret { MASKED_CLIENT_SECRET } else { "" },
            "hasClientSecret": has_secret, "createdAt": created, "updatedAt": updated}),
        );
    }
    Ok(Json(json!(out)))
}
pub async fn upsert_auth_provider(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(provider): Path<String>,
    Json(dto): Json<AuthProviderDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let enc = |v: &str| -> Result<String, ApiError> {
        s.cipher
            .as_ref()
            .ok_or_else(|| ApiError::not_impl("auth-settings encrypt needs cipher seam (wave 13)"))?
            .encrypt(v)
            .map_err(ApiError::bad)
    };
    let client_id = dto.client_id.as_deref().map(enc).transpose()?;
    let secret = match dto.client_secret.as_deref() {
        Some(v) if v != MASKED_CLIENT_SECRET => Some(enc(v)?),
        _ => None,
    };
    let row: (Value,) = with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        let r: (Value,) = sqlx::query_as(
            r#"INSERT INTO "auth_settings" (tenant_id, id, "providerName", "isEnabled", "clientId", "clientSecret", "createdAt", "updatedAt")
               VALUES ($1::uuid, $2, $3, COALESCE($4, false), COALESCE($5,''), COALESCE($6,''), now(), now())
               ON CONFLICT (tenant_id, "providerName") DO UPDATE SET
                 "isEnabled" = COALESCE($4, "auth_settings"."isEnabled"),
                 "clientId" = COALESCE($5, "auth_settings"."clientId"),
                 "clientSecret" = COALESCE($6, "auth_settings"."clientSecret"),
                 "updatedAt" = now()
               RETURNING jsonb_build_object('tenantId',tenant_id,'id',id,'providerName',"providerName",
                 'isEnabled',"isEnabled",'createdAt',"createdAt",'updatedAt',"updatedAt")"#)
            .bind(t).bind(Uuid::new_v4().to_string()).bind(&provider)
            .bind(dto.is_enabled).bind(&client_id).bind(&secret)
            .fetch_one(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r)
    })).await?;
    Ok(Json(row.0))
}

// ---- block-settings ----
pub async fn get_block(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let data: Value = with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        let r: Option<(Value,)> = sqlx::query_as(
            r#"SELECT data FROM "BlockSettings" WHERE tenant_id = $1::uuid LIMIT 1"#)
            .bind(t).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        match r { Some((d,)) => Ok::<_, ApiError>(d), None => {
            let d = repo::block_defaults();
            sqlx::query(r#"INSERT INTO "BlockSettings" (tenant_id, id, data) VALUES ($1::uuid, $2, $3)
                ON CONFLICT DO NOTHING"#).bind(t).bind(Uuid::new_v4().to_string()).bind(&d)
                .execute(&mut *conn).await.map_err(repo::db_err)?;
            Ok(d)
        }}
    })).await?;
    Ok(Json(repo::deep_merge(repo::block_defaults(), &data)))
}
pub async fn update_block(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // DTO gates (existing pure logic).
    let dto: BlockSettingsDto = serde_json::from_value(body.clone()).unwrap_or_default();
    for r in [&dto.phone_order_restriction, &dto.ip_order_restriction]
        .into_iter()
        .flatten()
    {
        for (f, v) in [
            ("maxOrders", r.max_orders),
            ("timeWindowMinutes", r.time_window_minutes),
            ("blockDurationMinutes", r.block_duration_minutes),
        ] {
            if let Some(v) = v {
                validate_block_minimum(f, v, 1).map_err(|e| ApiError::bad(e.to_string()))?;
            }
        }
    }
    if let Some(a) = &dto.auto_block {
        for (f, v) in [
            ("failedLoginThreshold", a.failed_login_threshold),
            ("failedLoginWindowMinutes", a.failed_login_window_minutes),
        ] {
            if let Some(v) = v {
                validate_block_minimum(f, v, 1).map_err(|e| ApiError::bad(e.to_string()))?;
            }
        }
    }
    if let Some(wp) = &dto.wordpress_companion {
        if let Some(r) = &wp.order_restriction {
            if let Some(m) = &r.mode {
                validate_wp_mode(m).map_err(|e| ApiError::bad(e.to_string()))?;
            }
            for (f, v) in [
                ("maxOrders", r.max_orders),
                ("timeWindowMinutes", r.time_window_minutes),
            ] {
                if let Some(v) = v {
                    validate_block_minimum(f, v, 1).map_err(|e| ApiError::bad(e.to_string()))?;
                }
            }
            if r.message.as_ref().is_some_and(|m| m.chars().count() > 500) {
                return Err(ApiError::bad(
                    "message must be shorter than or equal to 500 characters",
                ));
            }
            if r.support_phone
                .as_ref()
                .is_some_and(|m| m.chars().count() > 32)
            {
                return Err(ApiError::bad(
                    "supportPhone must be shorter than or equal to 32 characters",
                ));
            }
        }
        if let Some(v) = wp.cod_ceiling.as_ref().and_then(|c| c.max_amount) {
            validate_block_minimum("maxAmount", v, 0).map_err(|e| ApiError::bad(e.to_string()))?;
        }
    }
    let out: Value =
        with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                let r: Option<(Value,)> = sqlx::query_as(
            r#"SELECT data FROM "BlockSettings" WHERE tenant_id = $1::uuid LIMIT 1 FOR UPDATE"#)
            .bind(t).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
                let current = repo::deep_merge(
                    repo::block_defaults(),
                    &r.map(|x| x.0).unwrap_or_else(|| json!({})),
                );
                let merged = repo::deep_merge(current, &body);
                sqlx::query(
                    r#"INSERT INTO "BlockSettings" (tenant_id, id, data) VALUES ($1::uuid, $2, $3)
            ON CONFLICT (tenant_id) DO UPDATE SET data = $3"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&merged)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(merged)
            })
        })
        .await?;
    Ok(Json(out))
}

#[cfg(test)]
mod tests {
    use super::{gated_feature_for_key, strip_unentitled_tracking};
    use std::collections::{BTreeMap, HashSet};

    #[test]
    fn tracking_keys_stripped_when_unentitled() {
        let mut map: BTreeMap<String, String> = [
            ("tracking_meta_pixel_id", "1"),
            ("tracking_tiktok_pixel_code", "2"),
            ("tracking_ga4_measurement_id", "G-1"),
            ("tracking_clarity_project_id", "3"),
            ("tracking_google_ads_conversion_id", "4"),
            ("tracking_send_pos_orders", "true"),
            ("tracking_consent_required", "true"),
            ("currency", "BDT"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        strip_unentitled_tracking(&mut map, &HashSet::new());
        assert_eq!(
            map.keys().map(String::as_str).collect::<Vec<_>>(),
            vec!["currency", "tracking_consent_required"]
        );
        let held: HashSet<String> = [
            "integration_meta".to_string(),
            "offline_conversion".to_string(),
        ]
        .into_iter()
        .collect();
        let mut map: BTreeMap<String, String> = [
            ("tracking_meta_pixel_id", "1"),
            ("tracking_send_manual_orders", "true"),
            ("tracking_ga4_measurement_id", "G-1"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        strip_unentitled_tracking(&mut map, &held);
        assert!(map.contains_key("tracking_meta_pixel_id"));
        assert!(map.contains_key("tracking_send_manual_orders"));
        assert!(!map.contains_key("tracking_ga4_measurement_id"));
    }

    #[test]
    fn gated_feature_mapping() {
        assert_eq!(
            gated_feature_for_key("tracking_send_incomplete_conversion_orders"),
            Some("offline_conversion")
        );
        assert_eq!(
            gated_feature_for_key("tracking_meta_enabled"),
            Some("integration_meta")
        );
        assert_eq!(gated_feature_for_key("currency"), None);
    }
}
