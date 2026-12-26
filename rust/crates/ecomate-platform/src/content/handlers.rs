//! Content handlers: blog + case-studies + client-reviews
//! (wave 9 lane C). Landing handlers in handlers_landing.rs.
//! Role gates verified from Node controllers: reads READ_ROLES,
//! writes SUPERADMIN+BILLING, public ungated.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};

use super::dto;
use super::repo::{self, CATEGORY, POST, TAG};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::rowjson::wall_now;
use crate::state::PlatformState;

pub(crate) fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

pub(crate) fn check_uuid(id: &str) -> Result<(), ApiError> {
    if uuid::Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(bad("Validation failed (uuid is expected)"))
    }
}

pub(crate) fn req_str<'a>(body: &'a Value, field: &str) -> Result<&'a str, ApiError> {
    body[field]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad(format!("{field} should not be empty")))
}

pub(crate) fn opt_str(body: &Value, field: &str) -> Option<String> {
    body[field].as_str().map(str::to_string)
}

/// Collect (field, value) pairs for fields present in body.
pub(crate) fn pick(body: &Value, fields: &[&str]) -> Vec<(String, Value)> {
    fields
        .iter()
        .filter(|f| body.get(**f).is_some())
        .map(|f| (f.to_string(), body[*f].clone()))
        .collect()
}

/// Media fields with Node legacy fallback (approx: new fields
/// win, legacy derived from thumbnail when absent).
pub(crate) fn media_fields(body: &Value, gallery: bool) -> Vec<(String, Value)> {
    media_fields_legacy(body, gallery, true)
}

/// `legacy` = table has featuredImageUrl/videoUrl columns
/// (BlogPost/CaseStudy yes; ClientReview NO — always emitting
/// them made every review insert reference missing columns: 500).
pub(crate) fn media_fields_legacy(
    body: &Value,
    gallery: bool,
    legacy: bool,
) -> Vec<(String, Value)> {
    let thumbnail_url = opt_str(body, "thumbnailUrl").or_else(|| opt_str(body, "featuredImageUrl"));
    let thumbnail_video = opt_str(body, "thumbnailVideoUrl").or_else(|| opt_str(body, "videoUrl"));
    let mut fields = vec![
        (
            "thumbnailType".into(),
            json!(opt_str(body, "thumbnailType").unwrap_or_else(|| "image".into())),
        ),
        ("thumbnailUrl".into(), json!(thumbnail_url)),
        ("thumbnailVideoUrl".into(), json!(thumbnail_video)),
        (
            "thumbnailAutoplay".into(),
            json!(body["thumbnailAutoplay"].as_bool().unwrap_or(false)),
        ),
        (
            "videos".into(),
            if body["videos"].is_array() {
                body["videos"].clone()
            } else {
                json!([])
            },
        ),
        (
            "galleryImages".into(),
            if body["galleryImages"].is_array() {
                body["galleryImages"].clone()
            } else {
                json!([])
            },
        ),
    ];
    if legacy {
        fields.push((
            "featuredImageUrl".into(),
            json!(opt_str(body, "featuredImageUrl").or_else(|| opt_str(body, "thumbnailUrl"))),
        ));
        fields.push((
            "videoUrl".into(),
            json!(opt_str(body, "videoUrl").or_else(|| opt_str(body, "thumbnailVideoUrl"))),
        ));
    }
    if gallery {
        fields.push((
            "galleryUrls".into(),
            if body["galleryUrls"].is_array() {
                body["galleryUrls"].clone()
            } else {
                json!([])
            },
        ));
    }
    fields
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub page: Option<String>,
    pub limit: Option<String>,
    pub status: Option<String>,
    pub search: Option<String>,
    pub q: Option<String>,
    #[serde(rename = "categoryId")]
    pub category_id: Option<String>,
    #[serde(rename = "tagId")]
    pub tag_id: Option<String>,
    #[serde(rename = "includeDeleted")]
    pub include_deleted: Option<String>,
    pub category: Option<String>,
    pub tag: Option<String>,
    pub section: Option<String>,
    pub locale: Option<String>,
}

// ── Blog public ───────────────────────────────────────────────────

pub async fn public_blog_list(
    State(state): State<PlatformState>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let (page, limit) = (
        dto::page_of(q.page.as_deref()),
        dto::limit_of(q.limit.as_deref(), 20),
    );
    let out = state
        .system_read("blog.read", |conn| {
            Box::pin(async move {
                repo::public_blog_list(
                    conn,
                    page,
                    limit,
                    q.category.as_deref(),
                    q.tag.as_deref(),
                    q.search.as_deref(),
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn public_blog_categories(State(state): State<PlatformState>) -> HandlerResult {
    let out = state
        .system_read("blog.read", |conn| {
            Box::pin(async move { repo::public_blog_categories(conn).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

pub async fn public_blog_by_slug(
    State(state): State<PlatformState>,
    Path(slug): Path<String>,
) -> HandlerResult {
    let out = state
        .system_read("blog.read", |conn| {
            Box::pin(async move { repo::public_blog_by_slug(conn, &slug).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Blog post not found"))),
    }
}

// ── Blog admin ────────────────────────────────────────────────────

pub async fn blog_list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (page, limit) = (
        dto::page_of(q.page.as_deref()),
        dto::limit_of(q.limit.as_deref(), 50),
    );
    let include_deleted = q.include_deleted.as_deref() == Some("true");
    let out = state
        .read(&op, "blog.read", |conn| {
            Box::pin(async move {
                repo::admin_blog_list(
                    conn,
                    page,
                    limit,
                    q.status.as_deref(),
                    q.search.as_deref(),
                    q.category_id.as_deref(),
                    q.tag_id.as_deref(),
                    include_deleted,
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn blog_get(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let out = state
        .read(&op, "blog.read", |conn| {
            Box::pin(async move { repo::blog_by_id(conn, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Blog post not found"))),
    }
}

fn blog_fields(body: &Value, create: bool) -> Result<Vec<(String, Value)>, ApiError> {
    let mut fields: Vec<(String, Value)> = Vec::new();
    if create {
        req_str(body, "titleEn")?;
        req_str(body, "titleBn")?;
        req_str(body, "contentEn")?;
    }
    if let Some(slug) = opt_str(body, "slug")
        && (!dto::slug_shape_ok(&slug) || slug.len() > 120)
    {
        return Err(bad(
            "slug must be lowercase letters, digits and single hyphens \
                 (no leading/trailing hyphen)",
        ));
    }
    let status = opt_str(body, "status").unwrap_or_else(|| "draft".into());
    if create || body.get("status").is_some() {
        if !["draft", "scheduled", "published", "archived"].contains(&status.as_str()) {
            return Err(bad("status must be one of the following values: \
                            draft, scheduled, published, archived"));
        }
        if status == "scheduled" && body.get("publishedAt").is_none_or(Value::is_null) {
            return Err(bad("A scheduled post needs a publish date (publishedAt)"));
        }
    }
    fields.extend(pick(
        body,
        &[
            "titleEn",
            "titleBn",
            "slug",
            "excerptEn",
            "excerptBn",
            "contentEn",
            "contentBn",
            "author",
            "categoryId",
            "readTime",
            "status",
            "publishedAt",
            "seoTitleEn",
            "seoTitleBn",
            "seoDescEn",
            "seoDescBn",
            "canonicalUrl",
        ],
    ));
    if create {
        let set = |fields: &mut Vec<(String, Value)>, name: &str, value: Value| {
            if !fields.iter().any(|(n, _)| n == name) {
                fields.push((name.into(), value));
            }
        };
        set(&mut fields, "contentBn", json!(""));
        set(&mut fields, "author", json!(""));
        set(&mut fields, "categoryId", Value::Null);
        set(&mut fields, "status", json!("draft"));
        if status == "published" && body.get("publishedAt").is_none_or(Value::is_null) {
            set(&mut fields, "publishedAt", json!(wall_now()));
        } else {
            set(&mut fields, "publishedAt", Value::Null);
        }
        if body.get("readTime").is_none_or(Value::is_null) {
            let minutes = body["contentEn"]
                .as_str()
                .and_then(dto::read_time_from_content);
            set(&mut fields, "readTime", json!(minutes));
        }
        fields.extend(media_fields(body, true));
    } else if body.get("thumbnailType").is_some()
        || body.get("thumbnailUrl").is_some()
        || body.get("featuredImageUrl").is_some()
        || body.get("videos").is_some()
        || body.get("galleryUrls").is_some()
    {
        fields.extend(media_fields(body, true));
    }
    Ok(fields)
}

fn tag_ids(body: &Value) -> Vec<String> {
    body["tagIds"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub async fn blog_create(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let mut fields = blog_fields(&body, true)?;
    let explicit_slug = opt_str(&body, "slug");
    let tags = tag_ids(&body);
    let out = state
        .write(&op, "blog.write", |conn| {
            Box::pin(async move {
                if explicit_slug.is_none() {
                    // Auto slug from titleEn, -2/-3 suffix on clash.
                    let base = dto::slugify(body["titleEn"].as_str().unwrap_or_default());
                    let mut slug = if base.is_empty() {
                        "post".to_string()
                    } else {
                        base
                    };
                    let mut n = 2;
                    loop {
                        let taken = crate::rowjson::fetch_json_one(
                            conn,
                            "SELECT jsonb_build_object('id', id) FROM \"BlogPost\" \
                             WHERE slug = $1 AND \"deletedAt\" IS NULL LIMIT 1",
                            &[repo::some(&slug)],
                        )
                        .await?
                        .is_some();
                        if !taken {
                            break;
                        }
                        slug = format!(
                            "{}-{n}",
                            dto::slugify(body["titleEn"].as_str().unwrap_or_default())
                        );
                        n += 1;
                    }
                    fields.push(("slug".into(), json!(slug)));
                }
                let row = repo::insert_row(
                    conn,
                    "BlogPost",
                    &fields,
                    POST,
                    "A live blog post already uses this slug",
                )
                .await?;
                let id = row["id"].as_str().unwrap_or_default().to_string();
                if !tags.is_empty() {
                    repo::set_post_tags(conn, &id, &tags).await?;
                }
                repo::blog_by_id(conn, &id)
                    .await?
                    .ok_or_else(|| ApiError(HttpError::internal()))
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn blog_update(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let fields = blog_fields(&body, false)?;
    let tags = if body.get("tagIds").is_some() {
        Some(tag_ids(&body))
    } else {
        None
    };
    let out = state
        .write(&op, "blog.write", |conn| {
            Box::pin(async move {
                if repo::blog_by_id(conn, &id).await?.is_none() {
                    return Err(ApiError(HttpError::not_found("Blog post not found")));
                }
                repo::update_row(
                    conn,
                    "BlogPost",
                    &id,
                    &fields,
                    POST,
                    "A live blog post already uses this slug",
                )
                .await?;
                if let Some(tags) = &tags {
                    repo::set_post_tags(conn, &id, tags).await?;
                }
                repo::blog_by_id(conn, &id)
                    .await?
                    .ok_or_else(|| ApiError(HttpError::internal()))
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn blog_delete(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let done = state
        .write(&op, "blog.write", |conn| {
            Box::pin(async move { repo::soft_delete_post(conn, &id).await })
        })
        .await?;
    if done {
        Ok(Json(json!({"deleted": true})))
    } else {
        Err(ApiError(HttpError::not_found("Blog post not found")))
    }
}

// ── Blog categories / tags ────────────────────────────────────────

pub async fn category_list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let rows = state
        .read(&op, "blog.read", |conn| {
            Box::pin(async move { repo::list_categories(conn).await })
        })
        .await?;
    // Nest into tree (Node categoryTree): postCount + children.
    let mut nodes: std::collections::HashMap<String, Value> = rows
        .iter()
        .map(|r| {
            let mut node = r.clone();
            node["children"] = json!([]);
            (r["id"].as_str().unwrap_or_default().to_string(), node)
        })
        .collect();
    let mut roots: Vec<Value> = Vec::new();
    for row in &rows {
        let id = row["id"].as_str().unwrap_or_default();
        let node = nodes.get(id).cloned().unwrap_or(Value::Null);
        let parent = row["parentId"].as_str().map(str::to_string);
        match parent.and_then(|p| nodes.get_mut(&p)) {
            Some(parent_node) => {
                if let Value::Array(children) = &mut parent_node["children"] {
                    children.push(node);
                }
            }
            None => roots.push(node),
        }
    }
    Ok(Json(Value::Array(roots)))
}

fn taxonomy_fields(
    body: &Value,
    create: bool,
    category: bool,
) -> Result<Vec<(String, Value)>, ApiError> {
    if create {
        req_str(body, "nameEn")?;
        req_str(body, "nameBn")?;
    }
    if let Some(slug) = opt_str(body, "slug")
        && !dto::slug_shape_ok(&slug)
    {
        return Err(bad(
            "slug must be lowercase letters, digits and single hyphens",
        ));
    }
    let mut fields = pick(body, &["nameEn", "nameBn", "slug"]);
    if category {
        fields.extend(pick(body, &["descEn", "descBn", "parentId", "sortOrder"]));
        if create {
            for (name, value) in [
                ("descEn", Value::Null),
                ("descBn", Value::Null),
                ("parentId", Value::Null),
                ("sortOrder", json!(0)),
            ] {
                if !fields.iter().any(|(n, _)| n == name) {
                    fields.push((name.into(), value));
                }
            }
        }
    }
    if create && opt_str(body, "slug").is_none() {
        let slug = dto::slugify(body["nameEn"].as_str().unwrap_or_default());
        fields.push(("slug".into(), json!(slug)));
    }
    Ok(fields)
}

macro_rules! taxonomy_handlers {
    ($list:ident, $create:ident, $update:ident, $delete:ident, $table:literal,
     $cols:expr, $category:expr, $conflict:literal, $entity:literal) => {
        pub async fn $create(
            State(state): State<PlatformState>,
            ctx: Option<Extension<OperatorContext>>,
            Json(body): Json<Value>,
        ) -> HandlerResult {
            let op = require_roles(&ctx, &WRITE_ROLES)?;
            let fields = taxonomy_fields(&body, true, $category)?;
            let out = state
                .write(&op, "blog.write", |conn| {
                    Box::pin(async move {
                        repo::insert_row(conn, $table, &fields, $cols, $conflict).await
                    })
                })
                .await?;
            Ok(Json(out))
        }

        pub async fn $update(
            State(state): State<PlatformState>,
            ctx: Option<Extension<OperatorContext>>,
            Path(id): Path<String>,
            Json(body): Json<Value>,
        ) -> HandlerResult {
            let op = require_roles(&ctx, &WRITE_ROLES)?;
            check_uuid(&id)?;
            let fields = taxonomy_fields(&body, false, $category)?;
            let out = state
                .write(&op, "blog.write", |conn| {
                    Box::pin(async move {
                        repo::update_row(conn, $table, &id, &fields, $cols, $conflict).await
                    })
                })
                .await?;
            match out {
                Some(v) => Ok(Json(v)),
                None => Err(ApiError::not_found($entity)),
            }
        }

        pub async fn $delete(
            State(state): State<PlatformState>,
            ctx: Option<Extension<OperatorContext>>,
            Path(id): Path<String>,
        ) -> HandlerResult {
            let op = require_roles(&ctx, &WRITE_ROLES)?;
            check_uuid(&id)?;
            let done = state
                .write(&op, "blog.write", |conn| {
                    Box::pin(async move { repo::delete_row(conn, $table, &id).await })
                })
                .await?;
            if done {
                Ok(Json(json!({"deleted": true})))
            } else {
                Err(ApiError::not_found($entity))
            }
        }
    };
}

taxonomy_handlers!(
    category_list2,
    category_create,
    category_update,
    category_delete,
    "BlogCategory",
    CATEGORY,
    true,
    "A blog category already uses this slug",
    "Blog category"
);

taxonomy_handlers!(
    tag_list2,
    tag_create,
    tag_update,
    tag_delete,
    "BlogTag",
    TAG,
    false,
    "A blog tag already uses this slug",
    "Blog tag"
);

pub async fn tag_list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "blog.read", |conn| {
            Box::pin(async move { repo::list_tags(conn).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}
