//! TemplateRelease console publish (T3/S6).
//!
//! Publication state only: which deployed template versions are
//! open to tenants. Stored as one PlatformSetting JSON row
//! (`template_releases`), same pattern as the lifecycle config —
//! no design/token/composition ever lives in the DB (code
//! catalog is the source of truth, see ecomate-domain
//! template_release). Absent row = DRAFT = hidden from the
//! tenant gallery. Publish is SUPERADMIN-only and re-validates
//! the budget gate server-side; deprecate removes a version from
//! new applies while websites already on it keep running.

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, READ_ROLES, SUPERADMIN_ONLY, require_roles};
use crate::rowjson::{db_err, wall_now};
use crate::state::{PlatformState, token_matches};
use ecomate_core::error::HttpError;
use ecomate_domain::settings::{ReleaseStatus, TEMPLATE_CATALOG, catalog_json, validate_publish};

/// PlatformSetting key holding the release-state JSON.
const RELEASES_KEY: &str = "template_releases";

/// Seed-published gallery releases so the staging gallery works
/// without a console MFA publish. Every deployed catalog
/// template is seeded — Classic included: seeding only Food
/// left the gallery with no Classic preset, so a merchant whose
/// website had moved to Food could not apply Classic back from
/// the gallery at all (Boss, 2026-12-30). Deltas are the
/// measured per-template budget reports (Classic is the engine
/// itself, delta 0; Essential 0.64/0.43; Food 1.4/1.7 KiB
/// gzip, caps 15/10). Active only while THEME_BUILDER_ENABLED
/// is true on saas-api (staging first; production stays dark
/// until Boss review). An explicit console row (publish or
/// deprecate) always wins.
const SEEDED_RELEASES: &[(&str, &str, &str, f64, f64)] = &[
    (
        "classic",
        "1.0.0",
        "classic engine delta JS 0KiB CSS 0KiB gzip (caps 15/10)",
        0.0,
        0.0,
    ),
    (
        "essential",
        "1.0.0",
        "essential budget JS 0.64KiB CSS 0.43KiB gzip (caps 15/10)",
        0.64,
        0.43,
    ),
    (
        "food",
        "1.0.0",
        "food budget JS 1.4KiB CSS 1.7KiB gzip (caps 15/10)",
        1.4,
        1.7,
    ),
];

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

/// Stored releases plus seed rows for templates with no explicit
/// row, when the builder flag is on.
fn effective_releases(releases: &[Value], seed_enabled: bool) -> Vec<Value> {
    let mut out = releases.to_vec();
    if seed_enabled {
        for (template_id, version, budget_ref, delta_js, delta_css) in SEEDED_RELEASES {
            if release_row(&out, template_id, version).is_none() {
                out.push(json!({
                    "templateId": template_id,
                    "version": version,
                    "status": "PUBLISHED",
                    "publishedAt": Value::Null,
                    "publishedBy": "seed:theme-builder",
                    "budgetReportRef": budget_ref,
                    "deltaJsKiBGzip": delta_js,
                    "deltaCssKiBGzip": delta_css,
                }));
            }
        }
    }
    out
}

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

async fn load_releases(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(RELEASES_KEY)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let stored = row.map(|(v,)| match v {
        Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::Null),
        other => other,
    });
    Ok(stored
        .as_ref()
        .and_then(|v| v.get("releases"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

async fn save_releases(conn: &mut PgConnection, releases: &[Value]) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "PlatformSetting" (key, value, "updatedAt")
           VALUES ($1, $2::jsonb, $3::timestamp)
           ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt""#,
    )
    .bind(RELEASES_KEY)
    .bind(json!({ "releases": releases }))
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

fn release_row<'a>(releases: &'a [Value], template_id: &str, version: &str) -> Option<&'a Value> {
    releases.iter().find(|r| {
        r.get("templateId").and_then(Value::as_str) == Some(template_id)
            && r.get("version").and_then(Value::as_str) == Some(version)
    })
}

/// Console view: every deployed catalog version with its release
/// state (absent = DRAFT). Undeployed versions never appear, so
/// they can never be published from the console.
fn console_view(releases: &[Value]) -> Value {
    let templates: Vec<Value> = TEMPLATE_CATALOG
        .iter()
        .map(|t| {
            let row = release_row(releases, t.id, t.version);
            let mut entry = catalog_json(t);
            entry["status"] = json!(
                row.and_then(|r| r.get("status"))
                    .and_then(Value::as_str)
                    .filter(|s| ReleaseStatus::parse(s).is_some())
                    .unwrap_or("DRAFT")
            );
            entry["publishedAt"] = row
                .and_then(|r| r.get("publishedAt"))
                .cloned()
                .unwrap_or(Value::Null);
            entry["publishedBy"] = row
                .and_then(|r| r.get("publishedBy"))
                .cloned()
                .unwrap_or(Value::Null);
            entry["budgetReportRef"] = row
                .and_then(|r| r.get("budgetReportRef"))
                .cloned()
                .unwrap_or(Value::Null);
            entry["deltaJsKiBGzip"] = row
                .and_then(|r| r.get("deltaJsKiBGzip"))
                .cloned()
                .unwrap_or(Value::Null);
            entry["deltaCssKiBGzip"] = row
                .and_then(|r| r.get("deltaCssKiBGzip"))
                .cloned()
                .unwrap_or(Value::Null);
            entry
        })
        .collect();
    json!({ "templates": templates })
}

/// Tenant gallery view: PUBLISHED versions only. Draft and
/// deprecated versions are absent (hidden, never locked).
fn published_view(releases: &[Value]) -> Value {
    let templates: Vec<Value> = TEMPLATE_CATALOG
        .iter()
        .filter(|t| {
            release_row(releases, t.id, t.version)
                .and_then(|r| r.get("status"))
                .and_then(Value::as_str)
                == Some("PUBLISHED")
        })
        .map(catalog_json)
        .collect();
    json!({ "templates": templates })
}

/// GET /api/template-releases (console READ_ROLES)
pub async fn list_releases(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &READ_ROLES)?;
    let view = state
        .read(&op, "websites.template-releases.read", |conn| {
            Box::pin(async move {
                let releases =
                    effective_releases(&load_releases(conn).await?, theme_builder_enabled());
                Ok::<_, ApiError>(console_view(&releases))
            })
        })
        .await?;
    Ok(Json(view))
}

/// POST /api/template-releases/publish (console SUPERADMIN)
/// Body: {templateId, version, budgetReportRef, deltaJsKiBGzip,
/// deltaCssKiBGzip}. The budget gate is re-validated here; the
/// console hiding the button without a report is not the gate.
pub async fn publish_release(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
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
    let report_ref = body
        .get("budgetReportRef")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let delta_js = body
        .get("deltaJsKiBGzip")
        .and_then(Value::as_f64)
        .unwrap_or(f64::NAN);
    let delta_css = body
        .get("deltaCssKiBGzip")
        .and_then(Value::as_f64)
        .unwrap_or(f64::NAN);
    validate_publish(&template_id, &version, &report_ref, delta_js, delta_css)
        .map_err(|errors| bad(errors.join("; ")))?;
    let published_by = op.id.clone();
    let view = state
        .write(&op, "websites.template-releases.publish", |conn| {
            Box::pin(async move {
                let mut releases =
                    effective_releases(&load_releases(conn).await?, theme_builder_enabled());
                releases.retain(|r| {
                    !(r.get("templateId").and_then(Value::as_str) == Some(&template_id)
                        && r.get("version").and_then(Value::as_str) == Some(&version))
                });
                releases.push(json!({
                    "templateId": template_id,
                    "version": version,
                    "status": "PUBLISHED",
                    "publishedAt": wall_now(),
                    "publishedBy": published_by,
                    "budgetReportRef": report_ref,
                    "deltaJsKiBGzip": delta_js,
                    "deltaCssKiBGzip": delta_css,
                }));
                save_releases(conn, &releases).await?;
                Ok::<_, ApiError>(console_view(&releases))
            })
        })
        .await?;
    Ok(Json(view))
}

/// POST /api/template-releases/deprecate (console SUPERADMIN)
/// Body: {templateId, version}. Gallery hides it for new
/// applies; websites already on it keep running.
pub async fn deprecate_release(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &SUPERADMIN_ONLY)?;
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
    if ecomate_domain::settings::catalog_template(&template_id, &version).is_none() {
        return Err(bad(format!(
            "template {template_id}@{version} is not in the deployed catalog"
        )));
    }
    let view = state
        .write(&op, "websites.template-releases.deprecate", |conn| {
            Box::pin(async move {
                let mut releases =
                    effective_releases(&load_releases(conn).await?, theme_builder_enabled());
                let mut found = false;
                for row in releases.iter_mut() {
                    if row.get("templateId").and_then(Value::as_str) == Some(&template_id)
                        && row.get("version").and_then(Value::as_str) == Some(&version)
                    {
                        row["status"] = json!("DEPRECATED");
                        found = true;
                    }
                }
                if !found {
                    return Err(bad("release is not published; nothing to deprecate"));
                }
                save_releases(conn, &releases).await?;
                Ok::<_, ApiError>(console_view(&releases))
            })
        })
        .await?;
    Ok(Json(view))
}

/// GET /api/internal/tenants/{tenantId}/template-releases
/// Service-token only; tenant-api proxies the tenant gallery.
/// Published versions only.
pub async fn internal_published(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Path(_tenant_id): Path<String>,
) -> HandlerResult {
    let provided = headers
        .get("x-platform-service-token")
        .and_then(|v| v.to_str().ok());
    if !token_matches(provided, &state.internal_token) {
        return Err(ApiError(HttpError::unauthorized("Unauthorized")));
    }
    let view = state
        .system_read("websites.template-releases.internal-read", |conn| {
            Box::pin(async move {
                let releases =
                    effective_releases(&load_releases(conn).await?, theme_builder_enabled());
                Ok::<_, ApiError>(published_view(&releases))
            })
        })
        .await?;
    Ok(Json(view))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn seed_publishes_every_catalog_template_only_when_enabled() {
        let off = effective_releases(&[], false);
        assert!(off.is_empty());
        let on = effective_releases(&[], true);
        let view = published_view(&on);
        let ids: Vec<&str> = view["templates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["templateId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["classic", "essential", "food"]);
    }

    #[test]
    fn gur_landing_only_never_in_website_gallery() {
        // Even a stale stored PUBLISHED gur row (seeded before
        // Boss clarified Gur is landing-only) must not surface:
        // published_view iterates the website catalog only.
        let stored = vec![json!({
            "templateId": "gur", "version": "1.0.0",
            "status": "PUBLISHED",
        })];
        let on = effective_releases(&stored, true);
        let view = published_view(&on);
        let ids: Vec<&str> = view["templates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["templateId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["classic", "essential", "food"]);
        let console = console_view(&on);
        assert!(
            console["templates"]
                .as_array()
                .unwrap()
                .iter()
                .all(|t| t["templateId"] != "gur")
        );
    }

    #[test]
    fn explicit_row_wins_over_seed() {
        let stored = vec![json!({
            "templateId": "food", "version": "1.0.0",
            "status": "DEPRECATED",
        })];
        let on = effective_releases(&stored, true);
        let view = published_view(&on);
        let ids: Vec<&str> = view["templates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["templateId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["classic", "essential"]);
    }
}
