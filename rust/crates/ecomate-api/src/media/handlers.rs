//! Media handlers (wave 13 SQL legs; storage behind seam).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::media::{
    MediaCategory, category_of_media, normalize_folder, validate_resize_params,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use uuid::Uuid;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
/// Object-storage seam (Node StorageService). None = delete/rename/
/// upload/resize never fake success (codec/seam gaps are named 501).
pub trait MediaStorage: Send + Sync {
    fn delete<'a>(&'a self, tenant: Uuid, key: &'a str) -> BoxFut<'a, Result<(), String>>;
    fn rename<'a>(
        &'a self,
        tenant: Uuid,
        old: &'a str,
        new: &'a str,
    ) -> BoxFut<'a, Result<String, String>>;
    /// Upload body (wave 16); default honest error until wired.
    /// Read object bytes (files delivery); default honest error.
    fn get<'a>(&'a self, _tenant: Uuid, _key: &'a str) -> BoxFut<'a, Result<Vec<u8>, String>> {
        Box::pin(async { Err("media get seam not wired".to_string()) })
    }
    fn put<'a>(
        &'a self,
        _tenant: Uuid,
        _key: &'a str,
        _body: Vec<u8>,
        _content_type: &'a str,
    ) -> BoxFut<'a, Result<(), String>> {
        Box::pin(async { Err("media put seam not wired".to_string()) })
    }
}
#[derive(Clone)]
pub struct MediaState {
    pub db: Arc<DbPool>,
    pub storage: Option<Arc<dyn MediaStorage>>,
    /// Derivatives queue seam (wave 18); None = upload succeeds,
    /// processing not queued (logged, Node schedule-failure parity).
    pub derivatives: Option<Arc<dyn super::handlers_upload::MediaDerivatives>>,
}
pub(super) fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::forbidden("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn rw() -> TxOptions {
    TxOptions::default()
}
fn category_name(c: MediaCategory) -> &'static str {
    match c {
        MediaCategory::Products => "products",
        MediaCategory::Branding => "branding",
        MediaCategory::Inbox => "inbox",
        MediaCategory::General => "general",
    }
}
fn with_category(mut row: Value) -> Value {
    let folder = row["folder"].as_str().map(str::to_string);
    let types: Vec<String> = row["attachments"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x["entityType"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let refs: Vec<&str> = types.iter().map(String::as_str).collect();
    row["category"] = json!(category_name(category_of_media(folder.as_deref(), &refs)));
    row
}

pub async fn list(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let page = q
        .page
        .as_deref()
        .and_then(|x| x.parse::<f64>().ok())
        .map(|v| (v.floor() as i64).max(1))
        .unwrap_or(1);
    let per = q
        .per_page
        .as_deref()
        .and_then(|x| x.parse::<f64>().ok())
        .map(|v| (v.floor() as i64).clamp(1, 100))
        .unwrap_or(24);
    if let Some(c) = q.category.as_deref().filter(|c| !c.is_empty())
        && !["products", "branding", "inbox", "general"].contains(&c)
    {
        return Err(ApiError::bad(
            "category must be products, branding, inbox or general",
        ));
    }
    let folder = match &q.folder {
        Some(f) => Some(normalize_folder(Some(f)).map_err(|e| ApiError::bad(e.to_string()))?),
        None => None,
    };
    let search = q.search.as_deref().filter(|x| !x.is_empty()).map(|x| {
        format!(
            "%{}%",
            x.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        )
    });
    let out = with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
        let sql = format!(r#"SELECT {} AS j, count(*) OVER() AS total,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('entityType',a."entityType",'entityId',a."entityId")
                        ORDER BY a."createdAt" ASC, a.id ASC)
                      FROM "MediaAttachment" a WHERE a.tenant_id = $1::uuid AND a."mediaId" = m.id),
                     '[]'::jsonb) AS atts
            FROM "Media" m WHERE m.tenant_id = $1::uuid
              AND ($2::text IS NULL OR m.filename ILIKE $2 ESCAPE '\')
              AND ($3::text IS NULL OR starts_with(m."mimeType", $3))
              AND (NOT $4 OR NOT (starts_with(m."mimeType",'image/') OR starts_with(m."mimeType",'video/')
                                   OR starts_with(m."mimeType",'audio/')))
              AND ($5::bool IS NULL OR EXISTS (SELECT 1 FROM "MediaAttachment" a
                    WHERE a.tenant_id = $1::uuid AND a."mediaId" = m.id) = $5)
              AND ($6::text IS NULL OR m.folder = $6 OR ($7 AND starts_with(m.folder, $6 || '/')))
              AND ($8::text IS NULL OR m.folder = $8 OR starts_with(m.folder, $8 || '/'))
              AND (NOT $9 OR NOT (m.folder IN ('products','branding','inbox')
                    OR starts_with(m.folder,'products/') OR starts_with(m.folder,'branding/')
                    OR starts_with(m.folder,'inbox/')))
            ORDER BY m."createdAt" DESC, m.id DESC LIMIT $10 OFFSET $11"#, repo::MEDIA_JSON);
        let type_prefix = match q.r#type.as_deref() {
            Some(x @ ("image" | "video" | "audio")) => Some(format!("{x}/")), _ => None };
        let folder_filter = match (&folder, &search) {
            (Some(f), Some(_)) if f.is_empty() => None,
            (Some(f), _) => Some(f.clone()), _ => None };
        let subtree = search.is_some() && folder.as_deref().is_some_and(|f| !f.is_empty());
        let cat = q.category.as_deref().filter(|c| !c.is_empty() && *c != "general")
            .map(str::to_string);
        let rows: Vec<(Value, i64, Value)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(t).bind(&search).bind(&type_prefix).bind(q.r#type.as_deref() == Some("other"))
            .bind(match q.attached.as_deref() { Some("yes") => Some(true), Some("no") => Some(false), _ => None })
            .bind(&folder_filter).bind(subtree).bind(&cat)
            .bind(q.category.as_deref() == Some("general"))
            .bind(per).bind((page - 1) * per)
            .fetch_all(&mut *conn).await.map_err(repo::db_err)?;
        let total = rows.first().map(|r| r.1).unwrap_or(0);
        let data: Vec<Value> = rows.into_iter().map(|(mut j, _, atts)| {
            let n = atts.as_array().map(|a| a.len()).unwrap_or(0);
            j["attachments"] = atts; j["_count"] = json!({"attachments": n});
            with_category(j)
        }).collect();
        Ok::<_, ApiError>(json!({"data": data, "meta": {"total": total, "page": page,
            "perPage": per, "totalPages": (total + per - 1) / per}}))
    })).await?;
    Ok(Json(out))
}

async fn media_row(s: &MediaState, t: Uuid, id: &str) -> Result<Option<Value>, ApiError> {
    let id = id.to_string();
    let row: Option<(Value, Value)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('tenantId',a.tenant_id,'id',a.id,
                        'mediaId',a."mediaId",'entityType',a."entityType",'entityId',a."entityId",
                        'createdAt',a."createdAt") ORDER BY a."createdAt" ASC, a.id ASC)
                      FROM "MediaAttachment" a WHERE a.tenant_id = $1::uuid AND a."mediaId" = m.id),
                     '[]'::jsonb) AS atts
            FROM "Media" m WHERE m.tenant_id = $1::uuid AND m.id = $2"#,
                repo::MEDIA_JSON
            );
            let r: Option<(Value, Value)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(row.map(|(mut j, atts)| {
        let n = atts.as_array().map(|a| a.len()).unwrap_or(0);
        j["attachments"] = atts;
        j["_count"] = json!({"attachments": n});
        with_category(j)
    }))
}
pub async fn get_one(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    Ok(Json(
        media_row(&s, tenant(&ctx)?, &id)
            .await?
            .ok_or_else(|| ApiError::not_found("Media not found"))?,
    ))
}
pub async fn attachments(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let media = media_row(&s, t, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("Media not found"))?;
    let atts = media["attachments"].as_array().cloned().unwrap_or_default();
    let ids: Vec<String> = atts
        .iter()
        .filter_map(|a| a["entityId"].as_str().map(str::to_string))
        .collect();
    let names: Vec<(String, String, String)> = if ids.is_empty() {
        Vec::new()
    } else {
        with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
            let r: Vec<(String, String, String)> = sqlx::query_as(
                r#"SELECT 'product', id, name FROM "Product" WHERE tenant_id = $1::uuid AND id = ANY($2)
                   UNION ALL SELECT 'combo', id, name FROM "Combo" WHERE tenant_id = $1::uuid AND id = ANY($2)
                   UNION ALL SELECT 'category', id, name FROM "Category" WHERE tenant_id = $1::uuid AND id = ANY($2)"#)
                .bind(t).bind(&ids).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })).await?
    };
    let out: Vec<Value> = atts
        .iter()
        .map(|a| {
            let (et, eid) = (
                a["entityType"].as_str().unwrap_or(""),
                a["entityId"].as_str().unwrap_or(""),
            );
            let name = if et == "storefront" {
                format!("EcoMate Website · {eid}")
            } else {
                names
                    .iter()
                    .find(|(k, i, _)| k == et && i == eid)
                    .map(|(_, _, n)| n.clone())
                    .unwrap_or_else(|| eid.to_string())
            };
            json!({"entityType": et, "entityId": eid, "entityName": name})
        })
        .collect();
    Ok(Json(json!(out)))
}
pub async fn update_meta(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let alt = b.get("alt").and_then(Value::as_str).map(str::to_string);
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Media" m SET alt = COALESCE($3, alt)
            WHERE m.tenant_id = $1::uuid AND m.id = $2 RETURNING {} AS j"#,
                repo::MEDIA_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&alt)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(
        row.map(|r| r.0)
            .ok_or_else(|| ApiError::not_found("Media not found"))?,
    ))
}
pub async fn move_media(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let folder = normalize_folder(b.get("folder").and_then(Value::as_str))
        .map_err(|e| ApiError::bad(e.to_string()))?;
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Media" m SET folder = $3
            WHERE m.tenant_id = $1::uuid AND m.id = $2 RETURNING {} AS j"#,
                repo::MEDIA_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&folder)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(
        row.map(|r| r.0)
            .ok_or_else(|| ApiError::not_found("Media not found"))?,
    ))
}
pub async fn attach(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let et = b
        .get("entityType")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let eid = b
        .get("entityId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if et.trim().is_empty() || eid.trim().is_empty() {
        return Err(ApiError::bad("entityType and entityId are required"));
    }
    let row: (Value,) = with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        let exists: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "Media" WHERE tenant_id = $1::uuid AND id = $2"#)
            .bind(t).bind(&id).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        if exists.is_none() { return Err(ApiError::not_found("Media not found")); }
        let r: (Value,) = sqlx::query_as(
            r#"INSERT INTO "MediaAttachment" (tenant_id, id, "mediaId", "entityType", "entityId", "createdAt")
               VALUES ($1::uuid, $2, $3, $4, $5, now())
               ON CONFLICT DO NOTHING
               RETURNING jsonb_build_object('tenantId',tenant_id,'id',id,'mediaId',"mediaId",
                 'entityType',"entityType",'entityId',"entityId",'createdAt',"createdAt")"#)
            .bind(t).bind(Uuid::new_v4().to_string()).bind(&id).bind(&et).bind(&eid)
            .fetch_optional(&mut *conn).await.map_err(repo::db_err)?
            .unwrap_or_else(|| (json!({"mediaId": id, "entityType": et, "entityId": eid}),));
        Ok::<_, ApiError>(r)
    })).await?;
    Ok(Json(row.0))
}
pub async fn detach(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let et = b
        .get("entityType")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let eid = b
        .get("entityId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if et.trim().is_empty() || eid.trim().is_empty() {
        return Err(ApiError::bad("entityType and entityId are required"));
    }
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"DELETE FROM "MediaAttachment" WHERE tenant_id = $1::uuid
            AND "mediaId" = $2 AND "entityType" = $3 AND "entityId" = $4"#,
            )
            .bind(t)
            .bind(&id)
            .bind(&et)
            .bind(&eid)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Detached"})))
}

// ---- delete / rename (storage seam) ----
async fn delete_one(s: &MediaState, t: Uuid, id: &str, force: bool) -> Result<(), ApiError> {
    let media = media_row(s, t, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Media not found"))?;
    let n = media["_count"]["attachments"].as_u64().unwrap_or(0);
    if !force && n > 0 {
        return Err(ApiError::conflict(format!(
            "Media is attached to {n} item(s). Detach first or pass ?force=true."
        )));
    }
    let key = media["filename"].as_str().unwrap_or_default().to_string();
    if let Some(rest) = key.strip_prefix("t/") {
        let owner = rest.split('/').next().unwrap_or("");
        if owner.len() == 36 && !owner.eq_ignore_ascii_case(&t.to_string()) {
            return Err(ApiError::bad("Media storage key belongs to another tenant"));
        }
    }
    let storage = s
        .storage
        .as_ref()
        .ok_or_else(|| ApiError::not_impl("media delete needs storage seam (wave 13)"))?;
    if let Err(e) = storage.delete(t, &key).await {
        tracing::warn!(error = %e, "storage delete failed (Node logs and continues)");
    }
    let id = id.to_string();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(r#"DELETE FROM "Media" WHERE tenant_id = $1::uuid AND id = $2"#)
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}
#[derive(Debug, Default, Deserialize)]
pub struct ForceQuery {
    pub force: Option<String>,
}
pub async fn remove(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<ForceQuery>,
) -> HandlerResult {
    delete_one(
        &s,
        tenant(&ctx)?,
        &id,
        matches!(q.force.as_deref(), Some("true" | "1")),
    )
    .await?;
    Ok(Json(json!({"message": "Media deleted"})))
}
pub async fn bulk_delete(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let ids: Vec<String> = match b.get("ids") {
        Some(Value::Array(a)) if a.iter().all(Value::is_string) => a
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        _ => return Err(ApiError::bad("ids must be an array of media ids")),
    };
    if ids.len() > 500 {
        return Err(ApiError::bad("ids must contain at most 500 media ids"));
    }
    let force = b.get("force").and_then(Value::as_bool).unwrap_or(false);
    let mut seen = BTreeSet::new();
    let mut results = Vec::new();
    for id in ids.into_iter().filter(|i| seen.insert(i.clone())) {
        match delete_one(&s, t, &id, force).await {
            Ok(()) => results.push(json!({"id": id, "success": true})),
            Err(e) => results.push(json!({"id": id, "success": false,
                "error": e.0.message.as_str().unwrap_or("error").to_string()})),
        }
    }
    let ok = results
        .iter()
        .filter(|r| r["success"] == json!(true))
        .count();
    Ok(Json(
        json!({"succeeded": ok, "failed": results.len() - ok, "results": results}),
    ))
}
pub async fn rename(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(b): Json<Map<String, Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let media = media_row(&s, t, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("Media not found"))?;
    if media["_count"]["attachments"].as_u64().unwrap_or(0) > 0 {
        return Err(ApiError::conflict(
            "Media is attached — detach it before renaming, or change its display label instead",
        ));
    }
    let old_key = media["filename"].as_str().unwrap_or_default().to_string();
    let old_base = old_key.rsplit('/').next().unwrap_or("").to_string();
    let ext = old_base
        .rfind('.')
        .map(|i| old_base[i..].to_string())
        .unwrap_or_default();
    let name = b
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return Err(ApiError::bad("A file name cannot contain a path"));
    }
    if !ext.is_empty() && !name.to_lowercase().ends_with(&ext.to_lowercase()) {
        return Err(ApiError::bad(format!(
            "File name must keep its \"{ext}\" extension"
        )));
    }
    let clean: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "_. -".contains(*c))
        .collect::<String>()
        .trim()
        .chars()
        .take(100)
        .collect();
    if clean.is_empty() || clean == old_base {
        return Err(ApiError::bad("Enter a different file name"));
    }
    let prefix = old_key
        .rfind('/')
        .map(|i| old_key[..=i].to_string())
        .unwrap_or_default();
    let storage = s
        .storage
        .as_ref()
        .ok_or_else(|| ApiError::not_impl("media rename needs storage seam (wave 13)"))?;
    let new_key = storage
        .rename(t, &old_key, &format!("{prefix}{clean}"))
        .await
        .map_err(ApiError::bad)?;
    let old_url = media["url"].as_str().unwrap_or_default().to_string();
    let new_url = if old_url.contains("/api/files?") {
        format!("/api/files?key={}", new_key.replace('/', "%2F"))
    } else if old_url.contains(&old_key) {
        old_url.replace(&old_key, &new_key)
    } else {
        return Err(ApiError::bad("Could not rename this file"));
    };
    let row: Option<(Value,)> = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "Media" m SET filename = $3, url = $4
            WHERE m.tenant_id = $1::uuid AND m.id = $2 RETURNING {} AS j"#,
                repo::MEDIA_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(&new_key)
                .bind(&new_url)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(
        row.map(|r| r.0)
            .ok_or_else(|| ApiError::not_found("Media not found"))?,
    ))
}

// ---- folders ----
pub async fn folders_list(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (paths, counts): (Vec<String>, Vec<(String, i64)>) =
        with_tenant(&s.db, t, ro(), |conn| Box::pin(async move {
            let p: Vec<(String,)> = sqlx::query_as(
                r#"SELECT path FROM "MediaFolder" WHERE tenant_id = $1::uuid"#)
                .bind(t).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
            let c: Vec<(String, i64)> = sqlx::query_as(
                r#"SELECT folder, COUNT(*)::bigint FROM "Media" WHERE tenant_id = $1::uuid GROUP BY folder"#)
                .bind(t).fetch_all(&mut *conn).await.map_err(repo::db_err)?;
            Ok::<_, ApiError>((p.into_iter().map(|x| x.0).collect(), c))
        })).await?;
    let mut all: BTreeSet<String> = repo::BUILTIN.iter().map(|x| x.to_string()).collect();
    all.extend(paths);
    all.extend(counts.iter().map(|c| c.0.clone()));
    let ancestors: Vec<String> = all
        .iter()
        .flat_map(|p| {
            let parts: Vec<&str> = p.split('/').collect();
            (1..parts.len())
                .map(|i| parts[..i].join("/"))
                .collect::<Vec<_>>()
        })
        .collect();
    all.extend(ancestors);
    all.remove("");
    let folders: Vec<Value> = all.iter().map(|path| {
        let parts: Vec<&str> = path.split('/').collect();
        let (mut direct, mut total) = (0i64, 0i64);
        for (folder, count) in &counts {
            if folder == path { direct += count; total += count; }
            else if folder.starts_with(&format!("{path}/")) { total += count; }
        }
        json!({"path": path, "name": parts[parts.len() - 1],
            "parent": if parts.len() > 1 { parts[..parts.len() - 1].join("/") } else { String::new() },
            "depth": parts.len(),
            "builtin": parts.len() == 1 && repo::BUILTIN.contains(&path.as_str()),
            "fileCount": direct, "totalCount": total})
    }).collect();
    let root = counts
        .iter()
        .find(|c| c.0.is_empty())
        .map(|c| c.1)
        .unwrap_or(0);
    Ok(Json(json!({"folders": folders, "rootFileCount": root})))
}
pub async fn folder_create(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<FolderDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let path = normalize_folder(d.path.as_deref()).map_err(|e| ApiError::bad(e.to_string()))?;
    if path.is_empty() {
        return Err(ApiError::bad("Folder name is required"));
    }
    let p = path.clone();
    with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        let dup: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "MediaFolder" WHERE tenant_id = $1::uuid AND path = $2
               UNION ALL SELECT id FROM "Media" WHERE tenant_id = $1::uuid AND folder = $2 LIMIT 1"#)
            .bind(t).bind(&p).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        if dup.is_some() || repo::BUILTIN.contains(&p.as_str()) {
            return Err(ApiError::conflict(format!("Folder \"{p}\" already exists"))); }
        let parts: Vec<&str> = p.split('/').collect();
        for i in 1..=parts.len() {
            let ancestor = parts[..i].join("/");
            if repo::BUILTIN.contains(&ancestor.as_str()) { continue; }
            sqlx::query(r#"INSERT INTO "MediaFolder" (tenant_id, id, path, "createdAt", "updatedAt")
                VALUES ($1::uuid, $2, $3, now(), now()) ON CONFLICT (tenant_id, path) DO NOTHING"#)
                .bind(t).bind(Uuid::new_v4().to_string()).bind(&ancestor)
                .execute(&mut *conn).await.map_err(repo::db_err)?;
        }
        Ok::<_, ApiError>(())
    })).await?;
    Ok(Json(json!({"path": path})))
}
pub async fn folder_rename(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<FolderDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let from = normalize_folder(d.from.as_deref()).map_err(|e| ApiError::bad(e.to_string()))?;
    let to = normalize_folder(d.to.as_deref()).map_err(|e| ApiError::bad(e.to_string()))?;
    if from.is_empty() {
        return Err(ApiError::bad("Cannot rename the library root"));
    }
    if to.is_empty() {
        return Err(ApiError::bad("Folder name is required"));
    }
    if from == to {
        return Ok(Json(json!({"path": to})));
    }
    if repo::BUILTIN.contains(&from.as_str()) {
        return Err(ApiError::bad(format!(
            "Cannot rename the \"{from}\" category"
        )));
    }
    if to.starts_with(&format!("{from}/")) {
        return Err(ApiError::bad("A folder cannot be moved inside itself"));
    }
    let (f, tt) = (from.clone(), to.clone());
    with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        let src: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "MediaFolder" WHERE tenant_id = $1::uuid AND path = $2
               UNION ALL SELECT id FROM "Media" WHERE tenant_id = $1::uuid
                 AND (folder = $2 OR starts_with(folder, $3)) LIMIT 1"#)
            .bind(t).bind(&f).bind(format!("{f}/"))
            .fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        if src.is_none() { return Err(ApiError::not_found("Folder not found")); }
        let dup: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "MediaFolder" WHERE tenant_id = $1::uuid AND path = $2
               UNION ALL SELECT id FROM "Media" WHERE tenant_id = $1::uuid AND folder = $2 LIMIT 1"#)
            .bind(t).bind(&tt).fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
        if dup.is_some() { return Err(ApiError::conflict(format!("Folder \"{tt}\" already exists"))); }
        sqlx::query(r#"UPDATE "Media" SET folder = $3 || substr(folder, length($2) + 1)
            WHERE tenant_id = $1::uuid AND (folder = $2 OR starts_with(folder, $4))"#)
            .bind(t).bind(&f).bind(&tt).bind(format!("{f}/"))
            .execute(&mut *conn).await.map_err(repo::db_err)?;
        sqlx::query(r#"DELETE FROM "MediaFolder" f WHERE f.tenant_id = $1::uuid
            AND (f.path = $2 OR starts_with(f.path, $4)) AND EXISTS (
              SELECT 1 FROM "MediaFolder" x WHERE x.tenant_id = $1::uuid
              AND x.path = $3 || substr(f.path, length($2) + 1))"#)
            .bind(t).bind(&f).bind(&tt).bind(format!("{f}/"))
            .execute(&mut *conn).await.map_err(repo::db_err)?;
        sqlx::query(r#"UPDATE "MediaFolder" SET path = $3 || substr(path, length($2) + 1)
            WHERE tenant_id = $1::uuid AND (path = $2 OR starts_with(path, $4))"#)
            .bind(t).bind(&f).bind(&tt).bind(format!("{f}/"))
            .execute(&mut *conn).await.map_err(repo::db_err)?;
        Ok::<_, ApiError>(())
    })).await?;
    Ok(Json(json!({"path": to})))
}
#[derive(Debug, Default, Deserialize)]
pub struct PathQuery {
    pub path: Option<String>,
}
pub async fn folder_delete(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PathQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let path = normalize_folder(q.path.as_deref()).map_err(|e| ApiError::bad(e.to_string()))?;
    if path.is_empty() {
        return Err(ApiError::bad("Cannot delete the library root"));
    }
    if repo::BUILTIN.contains(&path.as_str()) {
        return Err(ApiError::bad(format!(
            "Cannot delete the \"{path}\" category"
        )));
    }
    let p = path.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let busy: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "Media" WHERE tenant_id = $1::uuid
                 AND (folder = $2 OR starts_with(folder, $3))
               UNION ALL SELECT id FROM "MediaFolder" WHERE tenant_id = $1::uuid
                 AND starts_with(path, $3) LIMIT 1"#,
            )
            .bind(t)
            .bind(&p)
            .bind(format!("{p}/"))
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if busy.is_some() {
                return Err(ApiError::conflict(
                    "Folder is not empty — move or delete its contents first",
                ));
            }
            let r = sqlx::query(
                r#"DELETE FROM "MediaFolder" WHERE tenant_id = $1::uuid AND path = $2"#,
            )
            .bind(t)
            .bind(&p)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if r.rows_affected() == 0 {
                return Err(ApiError::not_found("Folder not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"message": "Folder deleted"})))
}

// ---- resize + upload-from-url (wave 28) ----
#[derive(Debug, Default, Deserialize)]
pub struct ResizeQuery {
    pub path: Option<String>,
    pub w: Option<String>,
    pub h: Option<String>,
    pub q: Option<String>,
    pub fit: Option<String>,
    pub v: Option<String>,
}

/// Resolve a resize `path` (storage key, /uploads/... or
/// /api/files?key=...) to (owner tenant, key). Sensitive
/// categories are never served here (files-delivery parity).
fn resize_key(raw: &str, ctx_tenant: Option<Uuid>) -> Result<(Uuid, String), ApiError> {
    let mut key = raw.trim().trim_start_matches('/').to_string();
    if let Some(rest) = key.strip_prefix("api/files?") {
        let encoded = rest
            .split('&')
            .find_map(|p| p.strip_prefix("key="))
            .unwrap_or_default();
        key = percent_decode(encoded).ok_or_else(|| ApiError::not_found("File not found"))?;
    } else if let Some(rest) = key.strip_prefix("uploads/") {
        key = rest.to_string();
    }
    if key.is_empty()
        || key.contains('\\')
        || key
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err(ApiError::not_found("File not found"));
    }
    let parts: Vec<&str> = key.split('/').collect();
    if parts.len() >= 3 && parts[0] == "tenants" {
        let owner: Uuid = parts[1]
            .parse()
            .map_err(|_| ApiError::not_found("File not found"))?;
        if ["courier-settlement", "cvs", "backups"].contains(&parts[2]) {
            return Err(ApiError::not_found("File not found"));
        }
        return Ok((owner, key));
    }
    let owner = ctx_tenant.ok_or_else(|| ApiError::not_found("File not found"))?;
    Ok((owner, key))
}

fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// GET /api/images/resize?path=&w=&h=&q=&fit=&v= (public).
/// PNG/BMP sources resize for real (media::resize codec);
/// jpeg/webp/gif/avif/heic have no decoder in the workspace =
/// named conditional 501, never the original passed off as
/// resized. Quality is a no-op for PNG output.
pub async fn resize(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<ResizeQuery>,
) -> Result<axum::response::Response, ApiError> {
    use axum::http::{StatusCode, header};
    use axum::response::IntoResponse;
    let params = validate_resize_params(
        q.path.as_deref(),
        q.w.as_deref(),
        q.h.as_deref(),
        q.q.as_deref(),
        q.fit.as_deref(),
        q.v.as_deref(),
    )
    .map_err(|e| ApiError::bad(e.to_string()))?;
    if params.width.is_some_and(|w| w > 8192) || params.height.is_some_and(|h| h > 8192) {
        return Err(ApiError::bad("width/height must be at most 8192"));
    }
    let ctx_tenant = ctx
        .as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok());
    let (owner, key) = resize_key(&params.path, ctx_tenant)?;
    let storage = s.storage.as_ref().ok_or_else(|| {
        ApiError::not_impl("image resize needs the object-storage seam (MediaStorage get)")
    })?;
    let bytes = storage
        .get(owner, &key)
        .await
        .map_err(|_| ApiError::not_found("File not found"))?;
    let img = super::resize::decode_image(&bytes).map_err(|codec| {
        ApiError::not_impl(format!(
            "not yet ported (images/resize: {codec} — no image decoder crate in workspace)"
        ))
    })?;
    let resized = super::resize::resize_image(&img, params.width, params.height, params.fit)
        .map_err(ApiError::bad)?;
    let png = super::resize::encode_png(&resized).map_err(|_| ApiError(HttpError::internal()))?;
    let etag = {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(&png);
        format!(
            "\"{}\"",
            digest
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        )
    };
    let if_none = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if ecomate_domain::media::is_not_modified(if_none, &etag) {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response());
    }
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/png".to_string()),
            (header::ETAG, etag),
            (
                header::CACHE_CONTROL,
                if params.version.is_some() {
                    "public, max-age=31536000, immutable".to_string()
                } else {
                    "public, max-age=86400".to_string()
                },
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        png,
    )
        .into_response())
}

fn sniff_mime(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG") {
        Some("image/png")
    } else if data.starts_with(&[0xFF, 0xD8]) {
        Some("image/jpeg")
    } else if data.starts_with(b"GIF8") {
        Some("image/gif")
    } else if data.len() > 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("image/webp")
    } else if data.starts_with(b"BM") {
        Some("image/bmp")
    } else if data.len() > 12 && &data[4..8] == b"ftyp" {
        Some("image/avif")
    } else {
        None
    }
}

/// SSRF gate: http(s) only, host resolves only to public IPs.
/// (DNS is re-resolved by reqwest — rebinding TOCTOU remains a
/// named gap; IP-literal and resolved-private are refused.)
async fn assert_public_url(url: &reqwest::Url) -> Result<(), ApiError> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(ApiError::bad("url must be http or https"));
    }
    let host = url
        .host_str()
        .ok_or_else(|| ApiError::bad("url is invalid"))?
        .to_string();
    if host.eq_ignore_ascii_case("localhost") {
        return Err(ApiError::bad("url host is not allowed"));
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
        .await
        .map_err(|_| ApiError::bad("url host could not be resolved"))?
        .collect();
    if addrs.is_empty()
        || addrs
            .iter()
            .any(|a| ecomate_domain::tenancy::is_private_ip(&a.ip().to_string()))
    {
        return Err(ApiError::bad("url host is not allowed"));
    }
    Ok(())
}

/// POST /api/upload/from-url (wave 28): SSRF-guarded fetch
/// (redirects re-validated per hop, 15MB cap), then the same
/// ingest as multipart upload (magic-byte gate, dedup, storage
/// put, Media row, derivatives seam).
pub async fn upload_from_url(
    State(s): State<MediaState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<crate::guard::AuthUser>>,
    Json(d): Json<UploadFromUrlDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let raw_url = d
        .url
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .ok_or_else(|| ApiError::bad("url is required"))?
        .to_string();
    let folder = normalize_folder(d.folder.as_deref()).map_err(|e| ApiError::bad(e.to_string()))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ApiError(HttpError::internal()))?;
    let mut url: reqwest::Url = raw_url
        .parse()
        .map_err(|_| ApiError::bad("url is invalid"))?;
    let (bytes, content_type) = {
        let mut hops = 0;
        loop {
            assert_public_url(&url).await?;
            let resp = client
                .get(url.clone())
                .header(reqwest::header::ACCEPT, "image/*,video/*")
                .send()
                .await
                .map_err(|_| ApiError::bad("Could not fetch the file from the URL"))?;
            if resp.status().is_redirection() {
                hops += 1;
                if hops > 3 {
                    return Err(ApiError::bad("Too many redirects fetching the URL"));
                }
                let location = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| ApiError::bad("Could not fetch the file from the URL"))?
                    .to_string();
                url = url
                    .join(&location)
                    .map_err(|_| ApiError::bad("url is invalid"))?;
                continue;
            }
            if !resp.status().is_success() {
                return Err(ApiError::bad(format!(
                    "Could not fetch the file from the URL (HTTP {})",
                    resp.status().as_u16()
                )));
            }
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            let mut resp = resp;
            let mut bytes: Vec<u8> = Vec::new();
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|_| ApiError::bad("Could not fetch the file from the URL"))?
            {
                if bytes.len() + chunk.len() > 15 * 1024 * 1024 {
                    return Err(ApiError::bad("File too large (max 15MB)"));
                }
                bytes.extend_from_slice(&chunk);
            }
            break (bytes, content_type);
        }
    };
    let mime = if content_type.starts_with("image/") || content_type.starts_with("video/") {
        content_type
    } else {
        sniff_mime(&bytes)
            .ok_or_else(|| ApiError::bad("Only images and videos are allowed"))?
            .to_string()
    };
    let filename = d
        .filename
        .clone()
        .filter(|f| !f.trim().is_empty())
        .or_else(|| {
            url.path_segments()
                .and_then(|mut seg| seg.next_back())
                .filter(|f| !f.is_empty())
                .map(str::to_string)
        });
    let part = super::handlers_upload::Part {
        name: "file".into(),
        filename: filename.clone(),
        mimetype: mime,
        content: bytes,
    };
    let out = super::handlers_upload::ingest(
        &s,
        t,
        &part,
        &super::handlers_upload::IngestOpts {
            filename,
            alt: d.alt.clone(),
            uploaded_by: user.map(|Extension(u)| u.user_id),
            folder,
        },
    )
    .await?;
    // Record provenance (Node sourceUrl).
    if let Some(id) = out["id"].as_str().map(str::to_string) {
        let source = raw_url.clone();
        let _ = with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"UPDATE "Media" SET "sourceUrl"=$3
                       WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&id)
                .bind(&source)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await;
    }
    Ok(Json(out))
}
