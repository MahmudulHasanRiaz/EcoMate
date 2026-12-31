//! Landing/CMS/feed SQL legs (wave 13).
use super::dto::*;
use super::handlers::{SettingsState, held, ro, rw, tenant};
use super::repo;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::catalog::slugify;
use ecomate_domain::settings::{validate_landing_create, validate_landing_slug};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub search: Option<String>,
    pub status: Option<String>,
    /// Phase 7 EcoMate Website filter (landing list, gated).
    pub website_id: Option<String>,
}

/// Phase 7 landing assignment parse: dark = ignored (None);
/// flag on: absent = unchanged, null/empty = unassigned
/// (works without a website), uuid = that website, else 400.
fn landing_website(d: &LandingPageDto) -> Result<Option<Option<Uuid>>, ApiError> {
    if !crate::website_commerce::enabled() {
        return Ok(None);
    }
    match &d.website_id {
        None => Ok(None),
        Some(None) => Ok(Some(None)),
        Some(Some(s)) if s.trim().is_empty() => Ok(Some(None)),
        Some(Some(s)) => Uuid::parse_str(s.trim())
            .map(|u| Some(Some(u)))
            .map_err(|_| ApiError::bad("Invalid websiteId")),
    }
}
fn paging(q: &ListQuery) -> (i64, i64) {
    let page = q
        .page
        .as_deref()
        .and_then(|x| x.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.floor() as i64)
        .unwrap_or(1);
    let per = q
        .per_page
        .as_deref()
        .and_then(|x| x.parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| (v.floor() as i64).clamp(1, 100))
        .unwrap_or(20);
    (page, per)
}
fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total": total, "page": page, "perPage": per,
           "totalPages": if per > 0 { (total + per - 1) / per } else { 0 }})
}

// ---- landing-pages ----
pub async fn landing_list(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, per) = paging(&q);
    let search = q
        .search
        .as_deref()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(|x| {
            format!(
                "%{}%",
                x.replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_")
            )
        });
    let (active, draft): (Option<bool>, Option<bool>) = match q.status.as_deref() {
        Some("published") => (Some(true), Some(false)),
        Some("draft") => (None, Some(true)),
        Some("unpublished") => (Some(false), Some(false)),
        _ => (None, None),
    };
    let website = crate::website_commerce::parse_website_filter(
        q.website_id.as_deref(),
        crate::website_commerce::enabled(),
    )
    .map_err(|m| ApiError::bad(&m))?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Predicate text only with a filter (dark-safe).
            let pred = if website.is_some() {
                "AND lp.website_id = $7::uuid"
            } else {
                ""
            };
            let sql = format!(
                r#"SELECT {} AS j, count(*) OVER() AS total FROM "LandingPage" lp
            WHERE lp.tenant_id = $1::uuid
              AND ($2::text IS NULL OR lp.title ILIKE $2 ESCAPE '\' OR lp.slug ILIKE $2 ESCAPE '\')
              AND ($3::bool IS NULL OR lp."isActive" = $3)
              AND ($4::bool IS NULL OR lp."isDraft" = $4)
              {pred}
            ORDER BY lp."createdAt" DESC, lp.id DESC LIMIT $5 OFFSET $6"#,
                repo::landing_json(false)
            );
            let mut query = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&search)
                .bind(active)
                .bind(draft)
                .bind(per)
                .bind((page - 1) * per);
            if let Some(w) = website {
                query = query.bind(w);
            }
            let rows: Vec<(Value, i64)> =
                query.fetch_all(&mut *conn).await.map_err(repo::db_err)?;
            let total = rows.first().map(|r| r.1).unwrap_or(0);
            Ok::<_, ApiError>(
                json!({"data": rows.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                                 "meta": meta(total, page, per)}),
            )
        })
    })
    .await?;
    Ok(Json(out))
}
async fn landing_one(
    s: &SettingsState,
    t: Uuid,
    id: &str,
    public: bool,
) -> Result<Value, ApiError> {
    let id = id.to_string();
    let row: Option<(Value,)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "LandingPage" lp
            WHERE lp.tenant_id = $1::uuid AND lp.id = $2"#,
                if public {
                    repo::landing_json(true)
                } else {
                    repo::landing_json(false)
                }
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    row.map(|r| r.0)
        .ok_or_else(|| ApiError::not_found("Landing page not found"))
}
pub async fn landing_get(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    Ok(Json(landing_one(&s, tenant(&ctx)?, &id, false).await?))
}
fn custom_code_entitled(ctx: &Option<Extension<TenantContext>>) -> bool {
    can_use(&held(ctx), "admin_landing_custom_code")
}

/// Writing non-empty custom code needs the micro; clearing it
/// (empty/absent) always stays allowed.
fn assert_custom_code_write(
    ctx: &Option<Extension<TenantContext>>,
    d: &LandingPageDto,
) -> Result<(), ApiError> {
    let writes_code = [&d.custom_html, &d.custom_css, &d.custom_js]
        .into_iter()
        .flatten()
        .any(|v| !v.trim().is_empty());
    if writes_code && !custom_code_entitled(ctx) {
        return Err(ApiError::forbidden(
            "Feature \"admin_landing_custom_code\" is not included in your plan",
        ));
    }
    Ok(())
}

/// Version history (defect 5: only unpublish existed). Snapshots
/// live in trackingJson.__revisions (cap 5, newest first) — no
/// DDL, deploy-safe; stripped from every public/preview payload
/// in landing_by_slug. Rollback pushes the outgoing version, so
/// it is itself reversible (same rule as theme rollback).
const REVISION_CAP: usize = 5;
const CONTENT_KEYS: [&str; 9] = [
    "title",
    "slug",
    "pageType",
    "templateId",
    "sections",
    "customHtml",
    "customCss",
    "customJs",
    "productIds",
];

fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

fn revision_snapshot(row: &Value, saved_at: &str) -> Value {
    let mut snap = Map::new();
    snap.insert("savedAt".into(), json!(saved_at));
    for key in CONTENT_KEYS {
        snap.insert(key.into(), row.get(key).cloned().unwrap_or(Value::Null));
    }
    snap.insert(
        "primaryColor".into(),
        row.get("trackingJson")
            .and_then(|t| t.get("primaryColor"))
            .cloned()
            .unwrap_or(Value::Null),
    );
    Value::Object(snap)
}

fn same_content(a: &Value, b: &Value) -> bool {
    CONTENT_KEYS.iter().all(|k| a.get(k) == b.get(k))
}

/// Server-authoritative tracking merge: incoming keys win except
/// __revisions, which only the server writes.
fn merge_tracking(existing: &Value, incoming: Option<&Value>) -> Value {
    let mut out = existing.as_object().cloned().unwrap_or_default();
    if let Some(inc) = incoming.and_then(Value::as_object) {
        for (k, v) in inc {
            if k != "__revisions" {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(out)
}

fn push_revision(tracking: &mut Value, snapshot: Value) {
    if !tracking.is_object() {
        *tracking = json!({});
    }
    let Some(obj) = tracking.as_object_mut() else {
        return;
    };
    let mut revisions: Vec<Value> = obj
        .get("__revisions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if revisions
        .first()
        .is_some_and(|r| same_content(r, &snapshot))
    {
        return;
    }
    revisions.insert(0, snapshot);
    revisions.truncate(REVISION_CAP);
    obj.insert("__revisions".into(), Value::Array(revisions));
}

/// Sections must be an array when sent — a non-array silently
/// stored/returned as 0 sections is defect 4's failure mode.
fn validate_landing_arrays(d: &LandingPageDto) -> Result<(), ApiError> {
    for (name, v) in [
        ("sections", &d.sections),
        ("productIds", &d.product_ids),
        ("comboIds", &d.combo_ids),
    ] {
        if let Some(v) = v
            && !v.is_array()
        {
            return Err(ApiError::bad(format!("{name} must be an array")));
        }
    }
    if let Some(t) = &d.tracking_json
        && !t.is_object()
    {
        return Err(ApiError::bad("trackingJson must be an object"));
    }
    Ok(())
}

fn host_website(ctx: &Option<Extension<TenantContext>>) -> Option<Uuid> {
    crate::website_commerce::resolve_context(ctx.as_ref().map(|Extension(c)| c))
        .map(|w| w.website_id)
}

async fn landing_by_slug(
    s: &SettingsState,
    t: Uuid,
    slug: &str,
    published_only: bool,
    entitled: bool,
    // Phase 7 resolved host website (None = admin/legacy).
    host_website: Option<Uuid>,
) -> Result<Value, ApiError> {
    let slug = slug.to_string();
    let row: Option<(Value,)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Assigned page serves only its website; unassigned
            // (NULL) serves everywhere; assigned beats
            // unassigned for the same slug on its own host.
            let (pred, order) = if host_website.is_some() {
                (
                    "AND (lp.website_id IS NULL OR lp.website_id = $4::uuid)",
                    "ORDER BY (lp.website_id IS NOT NULL) DESC",
                )
            } else {
                ("", "")
            };
            let sql = format!(
                r#"SELECT {} AS j FROM "LandingPage" lp
            WHERE lp.tenant_id = $1::uuid AND lp.slug = $2
              AND (NOT $3 OR (lp."isActive" AND NOT lp."isDraft"))
              {pred} {order} LIMIT 1"#,
                repo::landing_json(true)
            );
            let mut query = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&slug)
                .bind(published_only);
            if let Some(w) = host_website {
                query = query.bind(w);
            }
            let r: Option<(Value,)> = query
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    // Custom-code serving gate: stored code is stripped from
    // preview/published output when the micro is not held.
    let mut page = row
        .map(|r| r.0)
        .ok_or_else(|| ApiError::not_found("Landing page not found"))?;
    if !entitled {
        for key in ["customHtml", "customCss", "customJs"] {
            page[key] = Value::Null;
        }
    }
    // Version history is admin-only, never public/preview.
    if let Some(tracking) = page.get_mut("trackingJson").and_then(Value::as_object_mut) {
        tracking.remove("__revisions");
    }
    Ok(page)
}
pub async fn landing_preview(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(slug): Path<String>,
) -> HandlerResult {
    Ok(Json(
        landing_by_slug(
            &s,
            tenant(&ctx)?,
            &slug,
            false,
            custom_code_entitled(&ctx),
            host_website(&ctx),
        )
        .await?,
    ))
}
pub async fn landing_published(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(slug): Path<String>,
) -> HandlerResult {
    Ok(Json(
        landing_by_slug(
            &s,
            tenant(&ctx)?,
            &slug,
            true,
            custom_code_entitled(&ctx),
            host_website(&ctx),
        )
        .await?,
    ))
}
pub async fn landing_create(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(mut d): Json<LandingPageDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_custom_code_write(&ctx, &d)?;
    validate_landing_arrays(&d)?;
    d.slug = d.slug.as_deref().map(slugify);
    validate_landing_create(d.title.as_deref(), d.slug.as_deref())
        .map_err(|e| ApiError::bad(e.to_string()))?;
    let website = landing_website(&d)?;
    let row: (Value,) = with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        // Slug unique per website scope (unassigned = its own
        // scope); dark keeps tenant-wide uniqueness.
        let exists: Option<(String,)> = match website {
            Some(w) => sqlx::query_as(
                r#"SELECT id FROM "LandingPage"
                   WHERE tenant_id = $1::uuid AND slug = $2
                     AND website_id IS NOT DISTINCT FROM $3::uuid"#)
                .bind(t).bind(d.slug.as_deref()).bind(w)
                .fetch_optional(&mut *conn).await.map_err(repo::db_err)?,
            None => sqlx::query_as(
                r#"SELECT id FROM "LandingPage" WHERE tenant_id = $1::uuid AND slug = $2"#)
                .bind(t).bind(d.slug.as_deref())
                .fetch_optional(&mut *conn).await.map_err(repo::db_err)?,
        };
        if exists.is_some() { return Err(ApiError::conflict("Slug already exists")); }
        let (cols, vals) = if website.is_some() {
            (", website_id", ", $14::uuid")
        } else {
            ("", "")
        };
        let sql = format!(r#"INSERT INTO "LandingPage" (tenant_id, id, title, slug, "pageType",
            "templateId", sections, "customHtml", "customCss", "customJs", "productIds",
            "comboIds", "trackingJson", "isActive", "isDraft", "publishedAt", "createdAt", "updatedAt"{cols})
            VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                    false, true, NULL, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'){vals})
            RETURNING {} AS j"#, repo::landing_json(false).replace("lp.", ""));
        let mut query = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(Uuid::new_v4().to_string()).bind(&d.title).bind(&d.slug)
            .bind(d.page_type.as_deref().unwrap_or("template"))
            .bind(d.template_id.clone().flatten())
            .bind(d.sections.clone().unwrap_or_else(|| json!([])))
            .bind(&d.custom_html).bind(&d.custom_css).bind(&d.custom_js)
            .bind(d.product_ids.clone().unwrap_or_else(|| json!([])))
            .bind(d.combo_ids.clone().unwrap_or_else(|| json!([])))
            .bind(d.tracking_json.clone().unwrap_or_else(|| json!({})));
        if let Some(w) = website {
            query = query.bind(w);
        }
        let r: (Value,) = query.fetch_one(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r)
    })).await?;
    Ok(Json(row.0))
}
pub async fn landing_update(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(mut d): Json<LandingPageDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_custom_code_write(&ctx, &d)?;
    validate_landing_arrays(&d)?;
    d.slug = d.slug.as_deref().map(slugify);
    if let Some(title) = &d.title
        && title.trim().is_empty()
    {
        return Err(ApiError::bad("Page title must not be empty"));
    }
    if let Some(slug) = &d.slug {
        validate_landing_slug(slug).map_err(|e| ApiError::bad(e.to_string()))?;
    }
    let website = landing_website(&d)?;
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            if website.is_some() || d.slug.is_some() {
                // Effective (slug, website) after this update must
                // be unique in its scope; dark = tenant-wide slug.
                let current: Option<(String, Option<Uuid>)> = if website.is_some() {
                    sqlx::query_as(
                        r#"SELECT slug, website_id FROM "LandingPage"
                       WHERE tenant_id = $1::uuid AND id = $2"#,
                    )
                    .bind(t)
                    .bind(&id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?
                } else {
                    None
                };
                let eff_slug = d
                    .slug
                    .clone()
                    .or_else(|| current.as_ref().map(|(s, _)| s.clone()));
                if let Some(slug) = &eff_slug {
                    let dup: Option<(String,)> = match website {
                        Some(w) => sqlx::query_as(
                            r#"SELECT id FROM "LandingPage"
                           WHERE tenant_id = $1::uuid AND slug = $2 AND id <> $3
                             AND website_id IS NOT DISTINCT FROM $4::uuid"#,
                        )
                        .bind(t)
                        .bind(slug)
                        .bind(&id)
                        .bind(w)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?,
                        None => sqlx::query_as(
                            r#"SELECT id FROM "LandingPage"
                           WHERE tenant_id = $1::uuid AND slug = $2 AND id <> $3"#,
                        )
                        .bind(t)
                        .bind(slug)
                        .bind(&id)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(repo::db_err)?,
                    };
                    if dup.is_some() {
                        return Err(ApiError::conflict("Slug already exists"));
                    }
                }
            }
            // Snapshot the outgoing version before overwriting it.
            let current_sql = format!(
                r#"SELECT {} AS j FROM "LandingPage" lp
                   WHERE lp.tenant_id = $1::uuid AND lp.id = $2"#,
                repo::landing_json(false)
            );
            let current: Option<(Value,)> =
                sqlx::query_as(sqlx::AssertSqlSafe(current_sql.as_str()))
                    .bind(t)
                    .bind(&id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            let Some((current,)) = current else {
                return Ok::<_, ApiError>(None);
            };
            let mut tracking = merge_tracking(
                current.get("trackingJson").unwrap_or(&Value::Null),
                d.tracking_json.as_ref(),
            );
            // Effective content after this update (absent = kept).
            let effective = json!({
                "title": d.title.clone().map(Value::String)
                    .unwrap_or_else(|| current["title"].clone()),
                "slug": d.slug.clone().map(Value::String)
                    .unwrap_or_else(|| current["slug"].clone()),
                "pageType": d.page_type.clone().map(Value::String)
                    .unwrap_or_else(|| current["pageType"].clone()),
                "templateId": match &d.template_id {
                    Some(v) => v.clone().map(Value::String).unwrap_or(Value::Null),
                    None => current["templateId"].clone(),
                },
                "sections": d.sections.clone()
                    .unwrap_or_else(|| current["sections"].clone()),
                "customHtml": d.custom_html.clone().map(Value::String)
                    .unwrap_or_else(|| current["customHtml"].clone()),
                "customCss": d.custom_css.clone().map(Value::String)
                    .unwrap_or_else(|| current["customCss"].clone()),
                "customJs": d.custom_js.clone().map(Value::String)
                    .unwrap_or_else(|| current["customJs"].clone()),
                "productIds": d.product_ids.clone()
                    .unwrap_or_else(|| current["productIds"].clone()),
            });
            if !same_content(&effective, &current) {
                push_revision(&mut tracking, revision_snapshot(&current, &now_rfc3339()));
            }
            let website_set = if website.is_some() {
                ", website_id = $15::uuid"
            } else {
                ""
            };
            let sql = format!(
                r#"UPDATE "LandingPage" lp SET
            title = COALESCE($3, title), slug = COALESCE($4, slug),
            "pageType" = COALESCE($5, "pageType"),
            "templateId" = CASE WHEN $6 THEN $7 ELSE "templateId" END,
            sections = COALESCE($8, sections), "customHtml" = COALESCE($9, "customHtml"),
            "customCss" = COALESCE($10, "customCss"), "customJs" = COALESCE($11, "customJs"),
            "productIds" = COALESCE($12, "productIds"), "comboIds" = COALESCE($13, "comboIds"),
            "trackingJson" = COALESCE($14, "trackingJson"), "updatedAt" = (now() AT TIME ZONE 'UTC'){website_set}
            WHERE lp.tenant_id = $1::uuid AND lp.id = $2 RETURNING {} AS j"#,
                repo::landing_json(false)
            );
            let mut query = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&d.title)
                .bind(&d.slug)
                .bind(&d.page_type)
                .bind(d.template_id.is_some())
                .bind(d.template_id.clone().flatten())
                .bind(&d.sections)
                .bind(&d.custom_html)
                .bind(&d.custom_css)
                .bind(&d.custom_js)
                .bind(&d.product_ids)
                .bind(&d.combo_ids)
                .bind(&tracking);
            if let Some(w) = website {
                query = query.bind(w);
            }
            let r: Option<(Value,)> = query
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.map(|r| r.0).ok_or_else(|| {
        ApiError::not_found("Landing page not found")
    })?))
}

/// POST /api/landing-pages/{id}/rollback {savedAt} — restore a
/// history snapshot; the outgoing version joins history first.
pub async fn landing_rollback(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let saved_at = body
        .get("savedAt")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("savedAt is required"))?
        .to_string();
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "LandingPage" lp
                   WHERE lp.tenant_id = $1::uuid AND lp.id = $2"#,
                repo::landing_json(false)
            );
            let current: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let Some((current,)) = current else {
                return Ok::<_, ApiError>(None);
            };
            let revision = current
                .get("trackingJson")
                .and_then(|t| t.get("__revisions"))
                .and_then(Value::as_array)
                .and_then(|revs| {
                    revs.iter()
                        .find(|r| r.get("savedAt").and_then(Value::as_str) == Some(&saved_at))
                        .cloned()
                })
                .ok_or_else(|| ApiError::not_found("Version not found"))?;
            let mut tracking =
                merge_tracking(current.get("trackingJson").unwrap_or(&Value::Null), None);
            if let Some(color) = revision.get("primaryColor")
                && !color.is_null()
                && let Some(obj) = tracking.as_object_mut()
            {
                obj.insert("primaryColor".into(), color.clone());
            }
            push_revision(&mut tracking, revision_snapshot(&current, &now_rfc3339()));
            let sql = format!(
                r#"UPDATE "LandingPage" lp SET
                   title = $3, slug = $4, "pageType" = $5,
                   "templateId" = $6, sections = $7,
                   "customHtml" = $8, "customCss" = $9,
                   "customJs" = $10, "productIds" = $11,
                   "trackingJson" = $12, "updatedAt" = now()
                   WHERE lp.tenant_id = $1::uuid AND lp.id = $2
                   RETURNING {} AS j"#,
                repo::landing_json(false)
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(revision.get("title").and_then(Value::as_str))
                .bind(revision.get("slug").and_then(Value::as_str))
                .bind(revision.get("pageType").and_then(Value::as_str))
                .bind(revision.get("templateId").and_then(Value::as_str))
                .bind(
                    revision
                        .get("sections")
                        .cloned()
                        .unwrap_or_else(|| json!([])),
                )
                .bind(revision.get("customHtml").and_then(Value::as_str))
                .bind(revision.get("customCss").and_then(Value::as_str))
                .bind(revision.get("customJs").and_then(Value::as_str))
                .bind(
                    revision
                        .get("productIds")
                        .cloned()
                        .unwrap_or_else(|| json!([])),
                )
                .bind(&tracking)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.map(|r| r.0).ok_or_else(|| {
        ApiError::not_found("Landing page not found")
    })?))
}
async fn landing_flip(
    s: SettingsState,
    ctx: Option<Extension<TenantContext>>,
    id: String,
    publish: bool,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            // Publishing snapshots the published version into
            // history (dedupe in push_revision).
            let mut tracking: Option<Value> = None;
            if publish {
                let sql = format!(
                    r#"SELECT {} AS j FROM "LandingPage" lp
                       WHERE lp.tenant_id = $1::uuid AND lp.id = $2"#,
                    repo::landing_json(false)
                );
                let current: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                if let Some((current,)) = current {
                    let mut merged =
                        merge_tracking(current.get("trackingJson").unwrap_or(&Value::Null), None);
                    push_revision(&mut merged, revision_snapshot(&current, &now_rfc3339()));
                    tracking = Some(merged);
                }
            }
            let sql = if publish {
                format!(
                    r#"UPDATE "LandingPage" lp SET "isActive" = true, "isDraft" = false,
                "publishedAt" = (now() AT TIME ZONE 'UTC'),
                "updatedAt" = (now() AT TIME ZONE 'UTC'),
                "trackingJson" = COALESCE($3, "trackingJson")
                WHERE lp.tenant_id = $1::uuid AND lp.id = $2 RETURNING {} AS j"#,
                    repo::landing_json(false)
                )
            } else {
                format!(
                    r#"UPDATE "LandingPage" lp SET "isActive" = false, "updatedAt" = (now() AT TIME ZONE 'UTC')
                WHERE lp.tenant_id = $1::uuid AND lp.id = $2 RETURNING {} AS j"#,
                    repo::landing_json(false)
                )
            };
            let mut query = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id);
            if publish {
                query = query.bind(&tracking);
            }
            let r: Option<(Value,)> = query
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.map(|r| r.0).ok_or_else(|| {
        ApiError::not_found("Landing page not found")
    })?))
}
pub async fn landing_publish(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    landing_flip(s, ctx, id, true).await
}
pub async fn landing_unpublish(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    landing_flip(s, ctx, id, false).await
}
pub async fn landing_delete(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"DELETE FROM "LandingPage" lp WHERE lp.tenant_id = $1::uuid AND lp.id = $2
            RETURNING {} AS j"#,
                repo::landing_json(false)
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.map(|r| r.0).ok_or_else(|| {
        ApiError::not_found("Landing page not found")
    })?))
}

#[cfg(test)]
mod revision_tests {
    use super::*;

    fn row(title: &str, sections: Value) -> Value {
        json!({"title": title, "slug": "eid-sale", "pageType": "template",
               "templateId": "eid-sale", "sections": sections,
               "customHtml": null, "customCss": null, "customJs": null,
               "productIds": [], "trackingJson": {"primaryColor": "#047857"}})
    }

    #[test]
    fn snapshot_keeps_three_sections_and_push_caps_and_dedupes() {
        let three = json!([{"type":"hero"},{"type":"featured-grid"},{"type":"checkout-form"}]);
        let snap = revision_snapshot(&row("Eid Sale", three), "2026-12-29T00:00:00Z");
        assert_eq!(snap["sections"].as_array().map(|a| a.len()), Some(3));
        let mut tracking = json!({"primaryColor": "#047857"});
        push_revision(&mut tracking, snap.clone());
        push_revision(&mut tracking, snap); // dedupe
        assert_eq!(tracking["__revisions"].as_array().map(|a| a.len()), Some(1));
        for i in 0..6 {
            push_revision(
                &mut tracking,
                revision_snapshot(&row(&format!("v{i}"), json!([])), &format!("t{i}")),
            );
        }
        assert_eq!(
            tracking["__revisions"].as_array().map(|a| a.len()),
            Some(REVISION_CAP)
        );
    }

    #[test]
    fn merge_tracking_never_accepts_client_revisions() {
        let existing = json!({"__revisions": [{"savedAt": "a"}], "primaryColor": "#111111"});
        let incoming = json!({"__revisions": [], "primaryColor": "#222222"});
        let merged = merge_tracking(&existing, Some(&incoming));
        assert_eq!(merged["__revisions"].as_array().map(|a| a.len()), Some(1));
        assert_eq!(merged["primaryColor"], "#222222");
    }
}

// ---- cms-pages ----
pub async fn cms_list(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows: Vec<(Value,)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "CmsPage" c WHERE c.tenant_id = $1::uuid
            ORDER BY c."sortOrder" ASC, c."createdAt" DESC, c.id DESC"#,
                repo::CMS_JSON
            );
            let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(json!(
        rows.into_iter().map(|r| r.0).collect::<Vec<_>>()
    )))
}
pub async fn cms_public(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows: Vec<(Value,)> = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let r: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',id,'slug',slug,'title',title,'type',type,'updatedAt',to_char("updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
               FROM "CmsPage" WHERE tenant_id = $1::uuid AND "isActive" = true
               ORDER BY "sortOrder" ASC, title ASC, id ASC"#)
            .bind(t).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r)
    })).await?;
    Ok(Json(json!(
        rows.into_iter().map(|r| r.0).collect::<Vec<_>>()
    )))
}
pub async fn cms_footer(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows: Vec<(Value,)> = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let r: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object('id',id,'slug',slug,'title',title,'type',type) AS j
               FROM "CmsPage" WHERE tenant_id = $1::uuid AND "isActive" = true AND "showInFooter" = true
               ORDER BY "sortOrder" ASC, title ASC, id ASC"#)
            .bind(t).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r)
    })).await?;
    Ok(Json(json!(
        rows.into_iter().map(|r| r.0).collect::<Vec<_>>()
    )))
}
async fn cms_one(
    s: &SettingsState,
    t: Uuid,
    col: &'static str,
    v: &str,
) -> Result<Option<Value>, ApiError> {
    let v = v.to_string();
    let row: Option<(Value,)> = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let sql = format!(r#"SELECT {} AS j FROM "CmsPage" c WHERE c.tenant_id = $1::uuid AND c.{col} = $2 LIMIT 1"#,
            repo::CMS_JSON);
        let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(&v).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r)
    })).await?;
    Ok(row.map(|r| r.0))
}
pub async fn cms_get(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    Ok(Json(
        cms_one(&s, tenant(&ctx)?, "id", &id)
            .await?
            .ok_or_else(|| ApiError::not_found("Page not found"))?,
    ))
}
pub async fn cms_by_slug(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(slug): Path<String>,
) -> HandlerResult {
    let page = cms_one(&s, tenant(&ctx)?, "slug", &slug)
        .await?
        .ok_or_else(|| ApiError::not_found("Page not found"))?;
    if page["isActive"] != json!(true) {
        return Err(ApiError::not_found("Page is not active"));
    }
    // Media-meta/image-rewrite seams absent: stored page as-is
    // (Node failure-safe fallback serves originals identically).
    Ok(Json(page))
}
type CmsFields = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<bool>,
    Option<bool>,
    Option<i64>,
    Option<String>,
    Option<Option<String>>,
    Option<Value>,
    Option<Option<String>>,
    Option<Option<String>>,
    Option<Option<String>>,
    Option<i64>,
);
fn cms_fields(b: &Map<String, Value>) -> CmsFields {
    let s = |k: &str| b.get(k).and_then(Value::as_str).map(str::to_string);
    let so = |k: &str| b.get(k).map(|v| v.as_str().map(str::to_string));
    (
        s("slug").map(|v| slugify(&v)),
        s("title"),
        s("content"),
        b.get("isActive").and_then(Value::as_bool),
        b.get("showInFooter").and_then(Value::as_bool),
        b.get("sortOrder").and_then(Value::as_i64),
        s("type"),
        so("templateKey"),
        b.get("config").cloned(),
        so("metaDescription"),
        so("ogImage"),
        so("effectiveDate"),
        b.get("version").and_then(Value::as_i64),
    )
}
pub async fn cms_create(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let f = cms_fields(&b);
    if f.0.as_deref() == Some("") {
        return Err(ApiError::bad("slug should not be empty"));
    }
    let row: (Value,) = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let dup: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "CmsPage" WHERE tenant_id = $1::uuid AND slug = $2"#,
            )
            .bind(t)
            .bind(&f.0)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if dup.is_some() {
                return Err(ApiError::conflict("Slug already exists"));
            }
            let sql = format!(
                r#"INSERT INTO "CmsPage" (tenant_id, id, slug, title, content, "isActive",
            "showInFooter", "sortOrder", type, "templateKey", config, "metaDescription", "ogImage",
            "effectiveDate", version, "createdAt", "updatedAt")
            VALUES ($1::uuid, $2, $3, $4, COALESCE($5,''), COALESCE($6,true), COALESCE($7,false),
                    COALESCE($8,0), COALESCE($9,'page'), $10, $11, $12, $13, $14::timestamptz,
                    COALESCE($15,1), now(), now())
            RETURNING {} AS j"#,
                repo::CMS_JSON.replace("c.", "")
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&f.0)
                .bind(&f.1)
                .bind(&f.2)
                .bind(f.3)
                .bind(f.4)
                .bind(f.5)
                .bind(&f.6)
                .bind(f.7.clone().flatten())
                .bind(&f.8)
                .bind(f.9.clone().flatten())
                .bind(f.10.clone().flatten())
                .bind(f.11.clone().flatten())
                .bind(f.12)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.0))
}
pub async fn cms_update(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let f = cms_fields(&b);
    if f.0.as_deref() == Some("") {
        return Err(ApiError::bad("slug should not be empty"));
    }
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        if let Some(slug) = &f.0 {
            let dup: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "CmsPage" WHERE tenant_id = $1::uuid AND slug = $2 AND id <> $3"#)
                .bind(t).bind(slug).bind(&id).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
            if dup.is_some() { return Err(ApiError::conflict("Slug already exists")); }
        }
        let sql = format!(r#"UPDATE "CmsPage" c SET slug = COALESCE($3, slug),
            title = COALESCE($4, title), content = COALESCE($5, content),
            "isActive" = COALESCE($6, "isActive"), "showInFooter" = COALESCE($7, "showInFooter"),
            "sortOrder" = COALESCE($8, "sortOrder"), type = COALESCE($9, type),
            "templateKey" = CASE WHEN $10 THEN $11 ELSE "templateKey" END,
            config = COALESCE($12, config),
            "metaDescription" = CASE WHEN $13 THEN $14 ELSE "metaDescription" END,
            "ogImage" = CASE WHEN $15 THEN $16 ELSE "ogImage" END,
            "effectiveDate" = CASE WHEN $17 THEN $18::timestamptz ELSE "effectiveDate" END,
            version = COALESCE($19, version), "updatedAt" = now()
            WHERE c.tenant_id = $1::uuid AND c.id = $2 RETURNING {} AS j"#, repo::CMS_JSON);
        let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(&id).bind(&f.0).bind(&f.1).bind(&f.2).bind(f.3).bind(f.4).bind(f.5)
            .bind(&f.6).bind(f.7.is_some()).bind(f.7.clone().flatten()).bind(&f.8)
            .bind(f.9.is_some()).bind(f.9.clone().flatten())
            .bind(f.10.is_some()).bind(f.10.clone().flatten())
            .bind(f.11.is_some()).bind(f.11.clone().flatten()).bind(f.12)
            .fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(r)
    })).await?;
    Ok(Json(
        row.map(|r| r.0)
            .ok_or_else(|| ApiError::not_found("Page not found"))?,
    ))
}
pub async fn cms_delete(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let n: u64 = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(r#"DELETE FROM "CmsPage" WHERE tenant_id = $1::uuid AND id = $2"#)
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    if n == 0 {
        return Err(ApiError::not_found("Page not found"));
    }
    Ok(Json(json!({"message": "Page deleted"})))
}

// ---- feed config ----
pub async fn feed_list(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows: Vec<(Value,)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "ProductFeedConfig"
            WHERE tenant_id = $1::uuid ORDER BY "createdAt" ASC, id ASC"#,
                repo::FEED_JSON
            );
            let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(json!(
        rows.into_iter().map(|r| r.0).collect::<Vec<_>>()
    )))
}
fn random_token() -> String {
    // 32 random bytes hex (Node crypto.randomBytes(32).toString('hex')).
    let a = Uuid::new_v4().as_bytes().to_owned();
    let b = Uuid::new_v4().as_bytes().to_owned();
    a.iter()
        .chain(b.iter())
        .map(|x| format!("{x:02x}"))
        .collect()
}
pub async fn feed_create(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let platform = b
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let token = random_token();
    let row: (Value,) = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let dup: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "ProductFeedConfig" WHERE tenant_id = $1::uuid AND platform = $2"#)
            .bind(t).bind(&platform).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
            if dup.is_some() {
                return Err(ApiError::bad(format!(
                    "Feed config for {platform} already exists"
                )));
            }
            let sql = format!(
                r#"INSERT INTO "ProductFeedConfig" (tenant_id, id, platform, "secureToken",
            "isActive", "excludeOutOfStock", "minPriceFilter", "googleProductCategory",
            "lastFetchedAt", "createdAt", "updatedAt")
            VALUES ($1::uuid, $2, $3, $4, true, $5, $6::numeric, $7, NULL, now(), now())
            RETURNING {} AS j"#,
                repo::FEED_JSON
            );
            let min_price = b.get("minPriceFilter").map(|v| match v {
                Value::Number(n) => n.to_string(),
                Value::String(x) => x.clone(),
                _ => String::new(),
            });
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&platform)
                .bind(&token)
                .bind(
                    b.get("excludeOutOfStock")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                )
                .bind(min_price.filter(|x| !x.is_empty()))
                .bind(b.get("googleProductCategory").and_then(Value::as_str))
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.0))
}
pub async fn feed_update(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let min_price = b.get("minPriceFilter").map(|v| match v {
        Value::Number(n) => Some(n.to_string()),
        Value::String(x) => Some(x.clone()),
        _ => None,
    });
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "ProductFeedConfig" SET
            "isActive" = COALESCE($3, "isActive"),
            "excludeOutOfStock" = COALESCE($4, "excludeOutOfStock"),
            "minPriceFilter" = CASE WHEN $5 THEN $6::numeric ELSE "minPriceFilter" END,
            "googleProductCategory" = CASE WHEN $7 THEN $8 ELSE "googleProductCategory" END,
            "updatedAt" = now()
            WHERE tenant_id = $1::uuid AND id = $2 RETURNING {} AS j"#,
                repo::FEED_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(b.get("isActive").and_then(Value::as_bool))
                .bind(b.get("excludeOutOfStock").and_then(Value::as_bool))
                .bind(b.contains_key("minPriceFilter"))
                .bind(min_price.flatten())
                .bind(b.contains_key("googleProductCategory"))
                .bind(b.get("googleProductCategory").and_then(Value::as_str))
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.map(|r| r.0).ok_or_else(|| {
        ApiError::not_found("Feed config not found")
    })?))
}
pub async fn feed_regenerate(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let token = random_token();
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "ProductFeedConfig" SET "secureToken" = $3, "updatedAt" = now()
            WHERE tenant_id = $1::uuid AND id = $2 RETURNING {} AS j"#,
                repo::FEED_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&token)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(row.map(|r| r.0).ok_or_else(|| {
        ApiError::not_found("Feed config not found")
    })?))
}
#[derive(Debug, Default, Deserialize)]
pub struct LogsQuery {
    pub platform: Option<String>,
}
pub async fn feed_logs(
    State(s): State<SettingsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<LogsQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows: Vec<(Value,)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT to_jsonb(l) AS j FROM "ProductFeedLog" l
               WHERE l.tenant_id = $1::uuid AND ($2::text IS NULL OR l.platform = $2)
               ORDER BY l."createdAt" DESC, l.id DESC LIMIT 100"#,
            )
            .bind(t)
            .bind(&q.platform)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(json!(
        rows.into_iter().map(|r| r.0).collect::<Vec<_>>()
    )))
}
