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
    axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> HandlerResult {
    // Public browser config: consent/identity flags + assigned
    // group browser ids for the resolved EcoMate Website (or an
    // explicit landing/store target). GA4/Clarity ids come from
    // centralized groups — previously hardcoded null, so tenant
    // GA4/Clarity tags never loaded. Secrets never leave here;
    // unentitled/disabled platforms resolve to null/empty.
    let t = tenant_pub(&ctx)?;
    let map = settings(
        &s,
        t,
        &[
            "tracking_consent_required",
            "tracking_advanced_matching",
            "tracking_customer_external_id",
            "tracking_meta_enabled",
            "tracking_tiktok_enabled",
            "tracking_ga4_enabled",
            "tracking_clarity_enabled",
        ],
    )
    .await?;
    let flag = |key: &str, env: &str| {
        repo::enabled(
            map.get(key).map(String::as_str),
            std::env::var(env).map(|v| v == "true").unwrap_or(false),
        )
    };
    let held = super::handlers_shared::held(&ctx);
    let (target_kind, target_id) = match (q.get("targetKind"), q.get("targetId")) {
        (Some(k), Some(id))
            if ecomate_domain::tracking::groups::valid_target_kind(k) && !id.is_empty() =>
        {
            (k.clone(), id.clone())
        }
        _ => (
            "website".to_string(),
            ctx.as_ref()
                .and_then(|Extension(c)| c.website_id.clone())
                .unwrap_or_else(|| "default".into()),
        ),
    };
    let groups = super::handlers_shared::load_groups_masked(&s, t).await;
    let assignments =
        super::handlers_shared::load_assignments(&s, t, &target_kind, &target_id).await;
    let browser_groups = |platform: &str| -> Vec<Value> {
        if !crate::guard::can_use(
            &held,
            ecomate_domain::tracking::groups::feature_key(platform),
        ) || !(map
            .get(&format!("tracking_{platform}_enabled"))
            .map(String::as_str)
            == Some("true")
            || (platform == "ga4"
                && !map.contains_key("tracking_ga4_enabled")
                && std::env::var("GA_MEASUREMENT_ID").is_ok_and(|v| !v.trim().is_empty())))
        {
            return Vec::new();
        }
        super::handlers_shared::resolved_for(&groups, &assignments, platform)
            .iter()
            .filter(|g| g["browserEnabled"].as_bool() != Some(false))
            .map(|g| super::handlers_shared::group_ref(platform, g))
            .filter(|g| !g["browserId"].as_str().unwrap_or("").is_empty())
            .collect()
    };
    let ga4 = browser_groups("ga4");
    let clarity = browser_groups("clarity");
    // Singular legacy fields = first assigned group (storefront
    // TrackingScripts shape); arrays carry every group.
    let first_id = |rows: &[Value]| {
        rows.first()
            .and_then(|g| g["browserId"].as_str())
            .map(str::to_string)
    };
    Ok(Json(json!({
        "consentRequired": flag("tracking_consent_required", "TRACKING_CONSENT_REQUIRED"),
        "advancedMatching": flag("tracking_advanced_matching", "TRACKING_ADVANCED_MATCHING"),
        "externalIdEnabled": flag("tracking_customer_external_id", "TRACKING_CUSTOMER_EXTERNAL_ID"),
        "ga4": first_id(&ga4).map(|id| json!({"measurementId": id})),
        "clarity": first_id(&clarity).map(|id| json!({"projectId": id})),
        "groups": {
            "meta": browser_groups("meta"),
            "tiktok": browser_groups("tiktok"),
            "ga4": ga4,
            "clarity": clarity,
        },
        "target": {"kind": target_kind, "id": target_id},
    })))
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
