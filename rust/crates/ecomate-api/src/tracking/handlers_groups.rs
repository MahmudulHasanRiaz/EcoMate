//! Centralized tracking groups admin API (Boss 2026-12-28).
//! GET/PUT /api/tracking/admin/groups — groups per platform
//! (secrets masked on read, merged on write), console per-platform
//! limits, target assignments (website/landing/store override),
//! assignable targets, and per-group dispatched-event counts
//! (proof numbers). Unentitled platforms are hidden entirely and
//! rejected on write (config-gated, fail-closed).

use super::dto::*;
use super::handlers::{TrackingState, tenant_pub};
use super::handlers_shared::{held, load_groups_masked, raw_settings_map, ro, rw};
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_db::{DbPool, with_tenant};
use ecomate_domain::tracking::groups as tgroups;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

fn limits_of(ctx: &Option<Extension<TenantContext>>) -> HashMap<&'static str, Option<i64>> {
    tgroups::PLATFORMS
        .iter()
        .map(|p| {
            (
                *p,
                ctx.as_ref()
                    .and_then(|Extension(c)| c.record.limit(tgroups::limit_key(p))),
            )
        })
        .collect()
}

/// Legacy flat-key / destinations sync from the first default live
/// group per platform, so pre-groups readers (old bridge clients,
/// Shopify pixel, storefront fallback) keep working. Groups stay
/// the source of truth; this is a one-way projection.
fn legacy_projection(groups: &Value) -> Vec<(&'static str, String)> {
    let first_default = |platform: &str| {
        tgroups::platform_groups(groups, platform)
            .iter()
            .find(|g| tgroups::is_live(g) && g["isDefault"].as_bool() == Some(true))
            .cloned()
    };
    let mut out: Vec<(&'static str, String)> = Vec::new();
    // Meta destinations array = every live meta group (old shape).
    let destinations: Vec<Value> = tgroups::platform_groups(groups, "meta")
        .iter()
        .map(|g| {
            json!({
                "id": g["id"], "label": g["name"], "pixelId": g["pixelId"],
                "accessToken": g["accessToken"], "enabled": g["enabled"],
                "browserPixelEnabled": g["browserEnabled"],
                "testEventCode": g["testEventCode"], "testMode": g["testMode"],
                "removedAt": g["removedAt"],
            })
        })
        .collect();
    out.push((
        "tracking_meta_destinations",
        Value::Array(destinations).to_string(),
    ));
    if let Some(g) = first_default("meta") {
        out.push(("tracking_meta_pixel_id", tgroups::browser_id("meta", &g)));
        out.push(("tracking_meta_access_token", tgroups::secret("meta", &g)));
        out.push((
            "tracking_meta_test_event_code",
            if g["testMode"].as_bool() == Some(true) {
                g["testEventCode"].as_str().unwrap_or("").to_string()
            } else {
                String::new()
            },
        ));
    }
    if let Some(g) = first_default("tiktok") {
        out.push((
            "tracking_tiktok_pixel_code",
            tgroups::browser_id("tiktok", &g),
        ));
        out.push((
            "tracking_tiktok_access_token",
            tgroups::secret("tiktok", &g),
        ));
        out.push((
            "tracking_tiktok_test_code",
            g["testCode"].as_str().unwrap_or("").to_string(),
        ));
        out.push((
            "tracking_tiktok_test_mode",
            (g["testMode"].as_bool() == Some(true)).to_string(),
        ));
    }
    if let Some(g) = first_default("ga4") {
        out.push((
            "tracking_ga4_measurement_id",
            tgroups::browser_id("ga4", &g),
        ));
        out.push(("tracking_ga4_api_secret", tgroups::secret("ga4", &g)));
        out.push((
            "tracking_ga4_server_events_enabled",
            (g["serverEventsEnabled"].as_bool() == Some(true)).to_string(),
        ));
    }
    if let Some(g) = first_default("clarity") {
        out.push((
            "tracking_clarity_project_id",
            tgroups::browser_id("clarity", &g),
        ));
    }
    out
}

/// Persist merged groups + legacy projection in one tenant tx.
pub(super) async fn persist_groups(
    db: &Arc<DbPool>,
    t: Uuid,
    groups: &Value,
) -> Result<(), ApiError> {
    let doc = groups.to_string();
    let legacy = legacy_projection(groups);
    with_tenant(db, t, rw(), |conn| {
        Box::pin(async move {
            for (key, value) in std::iter::once((tgroups::GROUPS_KEY, doc)).chain(legacy) {
                sqlx::query(
                    r#"INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
                       VALUES ($1::uuid, $2, $3, (now() AT TIME ZONE 'UTC'))
                       ON CONFLICT (tenant_id, key) DO UPDATE
                         SET value = EXCLUDED.value,
                             "updatedAt" = (now() AT TIME ZONE 'UTC')"#,
                )
                .bind(t)
                .bind(key)
                .bind(&value)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(())
        })
    })
    .await
}

/// Validate + merge + persist an incoming groups document.
/// Shared by the groups API and the generic settings writer, so
/// `tracking_groups` can never bypass masking/limits either way.
pub(crate) async fn save_groups(
    db: &Arc<DbPool>,
    t: Uuid,
    ctx: &Option<Extension<TenantContext>>,
    incoming: &Value,
) -> Result<Value, ApiError> {
    let held = held(ctx);
    for platform in tgroups::PLATFORMS {
        if incoming.get(platform).is_some() && !can_use(&held, tgroups::feature_key(platform)) {
            return Err(ApiError(ecomate_core::error::HttpError::forbidden(
                format!(
                    "Feature \"{}\" is not included in your plan",
                    tgroups::feature_key(platform)
                ),
            )));
        }
    }
    let map = raw_settings_map(&TrackingState { db: db.clone() }, t, &tgroups::SOURCE_KEYS).await;
    let stored = tgroups::groups_from_settings_env(&map, &tgroups::env_fallbacks());
    // Immutable ids: a stored group may only leave via soft
    // removal (removedAt), never by vanishing from the document —
    // historical dispatch rows must keep resolving.
    let mut id_errors: Vec<String> = Vec::new();
    for platform in tgroups::PLATFORMS {
        if incoming.get(platform).is_none() {
            continue;
        }
        let incoming_ids: Vec<&str> = incoming[platform]
            .as_array()
            .map(|rows| rows.iter().filter_map(|g| g["id"].as_str()).collect())
            .unwrap_or_default();
        for group in tgroups::platform_groups(&stored, platform) {
            let id = group["id"].as_str().unwrap_or("");
            if !incoming_ids.contains(&id) {
                id_errors.push(format!(
                    "{platform} group {id} cannot be deleted; remove it instead"
                ));
            }
        }
    }
    if !id_errors.is_empty() {
        return Err(ApiError(ecomate_core::error::HttpError::validation(
            id_errors,
        )));
    }
    let merged = tgroups::merge_incoming(incoming, &stored);
    let errors = tgroups::validate(&merged, &limits_of(ctx));
    if !errors.is_empty() {
        return Err(ApiError(ecomate_core::error::HttpError::validation(errors)));
    }
    persist_groups(db, t, &merged).await?;
    Ok(tgroups::masked(&merged))
}

pub async fn groups_get(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let held = held(&ctx);
    let entitled: Vec<&str> = tgroups::PLATFORMS
        .iter()
        .copied()
        .filter(|p| can_use(&held, tgroups::feature_key(p)))
        .collect();
    let all = load_groups_masked(&s, t).await;
    let mut groups = Map::new();
    let mut usage = Map::new();
    let mut limits = Map::new();
    let limit_map = limits_of(&ctx);
    for platform in &entitled {
        let items = tgroups::platform_groups(&all, platform);
        groups.insert(platform.to_string(), Value::Array(items.to_vec()));
        usage.insert(
            platform.to_string(),
            json!(items.iter().filter(|g| !tgroups::is_removed(g)).count()),
        );
        limits.insert(platform.to_string(), json!(limit_map[platform]));
    }
    // Assignments + targets + per-group dispatched counts.
    // Best-effort: pre-migration DBs return empty, never 500.
    let detail: Result<Value, ApiError> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let assignments: Vec<Value> = sqlx::query_scalar(
                r#"SELECT jsonb_build_object(
                     'targetKind', target_kind, 'targetId', target_id,
                     'platform', platform, 'groupIds', group_ids)
                   FROM "TrackingGroupAssignment" WHERE tenant_id = $1::uuid
                   ORDER BY target_kind, target_id, platform"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default();
            let landing: Vec<Value> = sqlx::query_scalar(
                r#"SELECT jsonb_build_object('id', id, 'name', title, 'slug', slug)
                   FROM "LandingPage" WHERE tenant_id = $1::uuid
                   ORDER BY "createdAt" DESC LIMIT 200"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default();
            let stores: Vec<Value> = sqlx::query_scalar(
                r#"SELECT jsonb_build_object(
                     'id', id::text, 'name', name, 'kind', kind::text,
                     'status', status::text)
                   FROM "Store" WHERE tenant_id = $1::uuid
                     AND kind::text <> 'NATIVE'
                   ORDER BY "createdAt" DESC LIMIT 200"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default();
            // Proof numbers: distinct events dispatched per group.
            let dispatched: Vec<Value> = sqlx::query_scalar(
                r#"SELECT jsonb_build_object(
                     'platform', provider, 'groupId', "groupId",
                     'sent', count(DISTINCT "snapshotId"))
                   FROM "TrackingDispatchEvent"
                   WHERE tenant_id = $1::uuid AND "toStatus" = 'SENT'
                     AND "groupId" IS NOT NULL
                   GROUP BY provider, "groupId""#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default();
            Ok::<_, ApiError>(json!({
                "assignments": assignments,
                "landingPages": landing,
                "stores": stores,
                "dispatchedByGroup": dispatched,
            }))
        })
    })
    .await;
    let detail = detail.unwrap_or_else(
        |_| json!({"assignments": [], "landingPages": [], "stores": [], "dispatchedByGroup": []}),
    );
    let websites: Vec<Value> = ctx
        .as_ref()
        .map(|Extension(c)| {
            c.record
                .websites
                .iter()
                .map(|w| {
                    json!({"id": w.id, "name": w.name, "slug": w.slug,
                           "host": w.main_host, "isDefault": w.is_default,
                           "status": w.status})
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Json(json!({
        "groups": Value::Object(groups),
        "limits": Value::Object(limits),
        "usage": Value::Object(usage),
        "assignments": detail["assignments"],
        "targets": {
            "websites": websites,
            "landingPages": detail["landingPages"],
            "stores": detail["stores"],
        },
        "dispatchedByGroup": detail["dispatchedByGroup"],
    })))
}

pub async fn groups_put(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let held = held(&ctx);
    let mut masked = load_groups_masked(&s, t).await;
    if let Some(incoming) = body.get("groups").filter(|v| v.is_object()) {
        masked = save_groups(&s.db, t, &ctx, incoming).await?;
    }
    if let Some(rows) = body.get("assignments").and_then(Value::as_array) {
        // Validate every row before writing any.
        let mut errors: Vec<String> = Vec::new();
        for row in rows {
            let kind = row["targetKind"].as_str().unwrap_or("");
            let id = row["targetId"].as_str().unwrap_or("");
            let platform = row["platform"].as_str().unwrap_or("");
            if !tgroups::valid_target_kind(kind) || id.is_empty() || id.len() > 128 {
                errors.push(format!("invalid assignment target {kind}/{id}"));
                continue;
            }
            if !tgroups::is_platform(platform) || !can_use(&held, tgroups::feature_key(platform)) {
                errors.push(format!("platform {platform} is not available"));
                continue;
            }
            if let Some(ids) = row["groupIds"].as_array() {
                let known: Vec<String> = tgroups::platform_groups(&masked, platform)
                    .iter()
                    .map(|g| g["id"].as_str().unwrap_or("").to_string())
                    .collect();
                for id in ids.iter().filter_map(Value::as_str) {
                    if !known.iter().any(|k| k == id) {
                        errors.push(format!("unknown {platform} group {id}"));
                    }
                }
            }
        }
        if !errors.is_empty() {
            return Err(ApiError(ecomate_core::error::HttpError::validation(errors)));
        }
        let rows = rows.clone();
        with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                for row in &rows {
                    let kind = row["targetKind"].as_str().unwrap_or("");
                    let id = row["targetId"].as_str().unwrap_or("");
                    let platform = row["platform"].as_str().unwrap_or("");
                    match row["groupIds"].as_array() {
                        // null/absent groupIds = clear override,
                        // back to default groups.
                        None => {
                            sqlx::query(
                                r#"DELETE FROM "TrackingGroupAssignment"
                                   WHERE tenant_id = $1::uuid AND target_kind = $2
                                     AND target_id = $3 AND platform = $4"#,
                            )
                            .bind(t)
                            .bind(kind)
                            .bind(id)
                            .bind(platform)
                            .execute(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                        }
                        Some(ids) => {
                            let ids = Value::Array(ids.clone());
                            sqlx::query(
                                r#"INSERT INTO "TrackingGroupAssignment"
                                     (tenant_id, target_kind, target_id, platform,
                                      group_ids, updated_at)
                                   VALUES ($1::uuid, $2, $3, $4, $5::jsonb, now())
                                   ON CONFLICT (tenant_id, target_kind, target_id, platform)
                                   DO UPDATE SET group_ids = EXCLUDED.group_ids,
                                                 updated_at = now()"#,
                            )
                            .bind(t)
                            .bind(kind)
                            .bind(id)
                            .bind(platform)
                            .bind(&ids)
                            .execute(&mut *conn)
                            .await
                            .map_err(repo::db_err)?;
                        }
                    }
                }
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    }
    Ok(Json(json!({"success": true, "groups": masked})))
}
