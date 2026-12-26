//! Case-study + client-review handlers (wave 9 lane C).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};

use super::dto;
use super::handlers::{
    ListQuery, bad, check_uuid, media_fields, media_fields_legacy, opt_str, pick, req_str,
};
use super::repo;
use super::repo_studies::{self, CASE_STUDY, REVIEW};
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

// ── Case studies ──────────────────────────────────────────────────

pub async fn public_case_studies(State(state): State<PlatformState>) -> HandlerResult {
    let out = state
        .system_read("case-studies.read", |conn| {
            Box::pin(async move { repo_studies::public_case_studies(conn).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

pub async fn public_case_study(
    State(state): State<PlatformState>,
    Path(slug): Path<String>,
) -> HandlerResult {
    let out = state
        .system_read("case-studies.read", |conn| {
            Box::pin(async move { repo_studies::case_study_by_slug(conn, &slug).await })
        })
        .await?;
    match out.filter(|r| r["isPublished"].as_bool() == Some(true)) {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Case study not found"))),
    }
}

pub async fn case_study_list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (page, limit) = (
        dto::page_of(q.page.as_deref()),
        dto::limit_of(q.limit.as_deref(), 50),
    );
    let out = state
        .read(&op, "case-studies.read", |conn| {
            Box::pin(async move {
                repo_studies::list_case_studies(conn, page, limit, q.q.as_deref()).await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn case_study_get(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let out = state
        .read(&op, "case-studies.read", |conn| {
            Box::pin(async move { repo_studies::case_study_by_id(conn, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Case study not found"))),
    }
}

fn case_study_fields(body: &Value, create: bool) -> Result<Vec<(String, Value)>, ApiError> {
    if create {
        for f in [
            "title",
            "slug",
            "client",
            "businessType",
            "problem",
            "solution",
            "outcome",
        ] {
            req_str(body, f)?;
        }
    }
    if let Some(slug) = opt_str(body, "slug")
        && !dto::slug_shape_ok(&slug)
    {
        return Err(bad(
            "slug must be lowercase letters, digits and single hyphens",
        ));
    }
    let mut fields = pick(
        body,
        &[
            "title",
            "slug",
            "client",
            "businessType",
            "problem",
            "solution",
            "outcome",
            "metrics",
            "websiteUrl",
            "seoTitle",
            "seoDescription",
            "isPublished",
        ],
    );
    if create {
        for (name, value) in [
            ("metrics", json!([])),
            ("websiteUrl", Value::Null),
            ("seoTitle", Value::Null),
            ("seoDescription", Value::Null),
            ("isPublished", json!(false)),
        ] {
            if !fields.iter().any(|(n, _)| n == name) {
                fields.push((name.into(), value));
            }
        }
        fields.extend(media_fields(body, false));
    } else if body.get("thumbnailType").is_some() || body.get("featuredImageUrl").is_some() {
        fields.extend(media_fields(body, false));
    }
    Ok(fields)
}

pub async fn case_study_create(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let fields = case_study_fields(&body, true)?;
    let slug = opt_str(&body, "slug").unwrap_or_default();
    let conflict = format!("A case study with the slug \"{slug}\" already exists");
    let out = state
        .write(&op, "case-studies.write", |conn| {
            Box::pin(async move {
                repo::insert_row(conn, "CaseStudy", &fields, CASE_STUDY, &conflict).await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn case_study_update(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let fields = case_study_fields(&body, false)?;
    let slug = opt_str(&body, "slug").unwrap_or_default();
    let conflict = format!("A case study with the slug \"{slug}\" already exists");
    let out = state
        .write(&op, "case-studies.write", |conn| {
            Box::pin(async move {
                repo::update_row(conn, "CaseStudy", &id, &fields, CASE_STUDY, &conflict).await
            })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Case study not found"))),
    }
}

pub async fn case_study_delete(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let done = state
        .write(&op, "case-studies.write", |conn| {
            Box::pin(async move { repo::delete_row(conn, "CaseStudy", &id).await })
        })
        .await?;
    if done {
        Ok(Json(json!({"deleted": true})))
    } else {
        Err(ApiError(HttpError::not_found("Case study not found")))
    }
}

// ── Client reviews ────────────────────────────────────────────────

pub async fn public_reviews(State(state): State<PlatformState>) -> HandlerResult {
    let out = state
        .system_read("client-reviews.read", |conn| {
            Box::pin(async move { repo_studies::public_reviews(conn).await })
        })
        .await?;
    Ok(Json(Value::Array(out)))
}

pub async fn review_list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (page, limit) = (
        dto::page_of(q.page.as_deref()),
        dto::limit_of(q.limit.as_deref(), 50),
    );
    let out = state
        .read(&op, "client-reviews.read", |conn| {
            Box::pin(async move {
                repo_studies::list_reviews(conn, page, limit, q.q.as_deref(), q.status.as_deref())
                    .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn review_get(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let out = state
        .read(&op, "client-reviews.read", |conn| {
            Box::pin(async move { repo_studies::review_by_id(conn, &id).await })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Client review not found"))),
    }
}

fn review_fields(body: &Value, create: bool) -> Result<Vec<(String, Value)>, ApiError> {
    if create {
        req_str(body, "reviewerName")?;
        req_str(body, "companyName")?;
        req_str(body, "quoteEn")?;
    }
    if let Some(rating) = body.get("rating").filter(|v| !v.is_null()) {
        let n = rating.as_i64().unwrap_or(0);
        if !(1..=5).contains(&n) {
            return Err(bad("rating must not be greater than 5"));
        }
    }
    if let Some(format) = opt_str(body, "format")
        && !["video_short", "video_standard", "image", "text"].contains(&format.as_str())
    {
        return Err(bad("format must be one of the following values: \
                        video_short, video_standard, image, text"));
    }
    if let Some(status) = opt_str(body, "status")
        && !["draft", "published"].contains(&status.as_str())
    {
        return Err(bad(
            "status must be one of the following values: draft, published",
        ));
    }
    let mut fields = pick(
        body,
        &[
            "reviewerName",
            "role",
            "companyName",
            "category",
            "location",
            "quoteEn",
            "quoteBn",
            "websiteUrl",
            "logoUrl",
            "rating",
            "metrics",
            "format",
            "videoProvider",
            "videoDuration",
            "caseStudyId",
            "sortOrder",
            "isFeatured",
            "status",
        ],
    );
    if create {
        for (name, value) in [
            ("role", Value::Null),
            ("category", Value::Null),
            ("location", Value::Null),
            ("quoteBn", Value::Null),
            ("websiteUrl", Value::Null),
            ("logoUrl", Value::Null),
            ("rating", Value::Null),
            ("metrics", json!([])),
            ("format", json!("text")),
            ("videoProvider", Value::Null),
            ("videoDuration", Value::Null),
            ("caseStudyId", Value::Null),
            ("sortOrder", json!(0)),
            ("isFeatured", json!(false)),
            ("status", json!("draft")),
            ("sourceKey", Value::Null),
        ] {
            if !fields.iter().any(|(n, _)| n == name) {
                fields.push((name.into(), value));
            }
        }
        fields.extend(media_fields_legacy(body, false, false));
    } else if body.get("thumbnailType").is_some() || body.get("videos").is_some() {
        fields.extend(media_fields_legacy(body, false, false));
    }
    Ok(fields)
}

pub async fn review_create(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let fields = review_fields(&body, true)?;
    let case_study_id = opt_str(&body, "caseStudyId");
    let out = state
        .write(&op, "client-reviews.write", |conn| {
            Box::pin(async move {
                if let Some(cs) = &case_study_id
                    && !repo_studies::case_study_exists(conn, cs).await?
                {
                    return Err(bad("Case study not found"));
                }
                repo::insert_row(
                    conn,
                    "ClientReview",
                    &fields,
                    REVIEW,
                    "Client review conflict",
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn review_update(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let fields = review_fields(&body, false)?;
    let case_study_id = opt_str(&body, "caseStudyId");
    let out = state
        .write(&op, "client-reviews.write", |conn| {
            Box::pin(async move {
                if let Some(cs) = &case_study_id
                    && !repo_studies::case_study_exists(conn, cs).await?
                {
                    return Err(bad("Case study not found"));
                }
                repo::update_row(
                    conn,
                    "ClientReview",
                    &id,
                    &fields,
                    REVIEW,
                    "Client review conflict",
                )
                .await
            })
        })
        .await?;
    match out {
        Some(v) => Ok(Json(v)),
        None => Err(ApiError(HttpError::not_found("Client review not found"))),
    }
}

pub async fn review_delete(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    check_uuid(&id)?;
    let done = state
        .write(&op, "client-reviews.write", |conn| {
            Box::pin(async move { repo::delete_row(conn, "ClientReview", &id).await })
        })
        .await?;
    if done {
        Ok(Json(json!({"deleted": true})))
    } else {
        Err(ApiError(HttpError::not_found("Client review not found")))
    }
}
