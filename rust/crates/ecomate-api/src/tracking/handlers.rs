//! Tracking: source-policy + public config. Capture/identity/
//! replay in handlers_capture/handlers_identity/handlers_admin;
//! erasure + monitoring aggregates in handlers_monitoring (wave 28).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;
#[derive(Clone)]
pub struct TrackingState {
    pub db: Arc<DbPool>,
}
pub(super) fn tenant_pub(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
async fn settings(
    s: &TrackingState,
    t: Uuid,
    keys: &[&str],
) -> Result<HashMap<String, String>, ApiError> {
    let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
    with_tenant(&s.db,t,ro(),|conn|Box::pin(async move{
  let rows:Vec<(String,String)>=sqlx::query_as(r#"SELECT key,value FROM "SystemSetting" WHERE tenant_id=$1::uuid AND key=ANY($2::text[])"#).bind(t).bind(&keys).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
  Ok::<_,ApiError>(rows.into_iter().collect())})).await
}
fn offline_entitled(ctx: &Option<Extension<TenantContext>>) -> bool {
    let held: std::collections::HashSet<String> = ctx
        .as_ref()
        .and_then(|Extension(c)| c.record.features.clone())
        .unwrap_or_default()
        .into_iter()
        .collect();
    crate::guard::can_use(&held, "offline_conversion")
}

/// Categories whose conversion sending is the offline_conversion
/// micro (POS / manual / incomplete-conversion orders).
fn is_offline_category(cat: &str) -> bool {
    matches!(cat, "POS" | "MANUAL" | "INCOMPLETE_CONVERSION")
}

pub async fn source_policy_get(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let keys: Vec<&str> = repo::CATEGORIES.iter().map(|c| c.1).collect();
    let map = settings(&s, t, &keys).await?;
    let entitled = offline_entitled(&ctx);
    let settings:Vec<Value>=repo::CATEGORIES.iter().map(|(cat,key,def,label,desc)|json!({"category":cat,"key":key,"label":label,"description":desc,"enabled":repo::enabled(map.get(*key).map(String::as_str),*def) && (entitled || !is_offline_category(cat)),"defaultValue":def})).collect();
    Ok(Json(
        json!({"settings":settings,"description":"Configure which order sources should have tracking events sent to advertising platforms (Meta, TikTok, etc.)."}),
    ))
}
pub async fn source_policy_post(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<SourcePolicyBody>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let cat = d.category.as_deref().unwrap_or("");
    let entry = repo::CATEGORIES
        .iter()
        .find(|c| c.0 == cat)
        .ok_or_else(|| ApiError::bad(format!("Invalid category: {cat}")))?;
    let enabled = d
        .enabled
        .ok_or_else(|| ApiError::bad("enabled must be a boolean value"))?;
    if enabled && is_offline_category(cat) && !offline_entitled(&ctx) {
        return Err(ApiError(ecomate_core::error::HttpError::forbidden(
            "Feature \"offline_conversion\" is not included in your plan",
        )));
    }
    with_tenant(&s.db,t,TxOptions::default(),|conn|Box::pin(async move{
  sqlx::query(r#"INSERT INTO "SystemSetting" (tenant_id,key,value,"updatedAt") VALUES ($1::uuid,$2,$3,(now() AT TIME ZONE 'UTC')) ON CONFLICT (tenant_id,key) DO UPDATE SET value=EXCLUDED.value,"updatedAt"=(now() AT TIME ZONE 'UTC')"#)
   .bind(t).bind(entry.1).bind(enabled.to_string()).execute(&mut *conn).await.map_err(repo::db_err)?;
  Ok::<_,ApiError>(())})).await?;
    Ok(Json(json!({"success":true})))
}
pub async fn config(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    // Node: isEnabledOrDefault(key,false,env) + identity flag + public
    // platform ids (entitlement-gated). GA4/Clarity ids stay null until
    // platform entitlement leg lands (never fake an id).
    let t = tenant_pub(&ctx)?;
    let map = settings(
        &s,
        t,
        &[
            "tracking_consent_required",
            "tracking_advanced_matching",
            "tracking_customer_external_id",
        ],
    )
    .await?;
    let flag = |key: &str, env: &str| {
        repo::enabled(
            map.get(key).map(String::as_str),
            std::env::var(env).map(|v| v == "true").unwrap_or(false),
        )
    };
    Ok(Json(
        json!({"consentRequired":flag("tracking_consent_required","TRACKING_CONSENT_REQUIRED"),
  "advancedMatching":flag("tracking_advanced_matching","TRACKING_ADVANCED_MATCHING"),
  "externalIdEnabled":flag("tracking_customer_external_id","TRACKING_CUSTOMER_EXTERNAL_ID"),
  "ga4":Value::Null,"clarity":Value::Null}),
    ))
}

#[cfg(test)]
mod tests {
    use super::is_offline_category;

    #[test]
    fn offline_categories() {
        assert!(is_offline_category("POS"));
        assert!(is_offline_category("MANUAL"));
        assert!(is_offline_category("INCOMPLETE_CONVERSION"));
        assert!(!is_offline_category("DIRECT_WEBSITE"));
        assert!(!is_offline_category("EXTERNAL_STORE"));
    }
}
