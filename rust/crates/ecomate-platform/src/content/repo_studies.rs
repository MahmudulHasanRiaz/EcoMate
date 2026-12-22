//! Case-study + client-review SQL legs (wave 9 lane C). Node
//! evidence: main 69d487c case-studies.drizzle.ts /
//! client-reviews.drizzle.ts (columns, filters, ordering).

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto;
use super::repo::{Binds, page_envelope, some};
use crate::error::ApiError;
use crate::rowjson::{Col, Kind, fetch_count, fetch_json, fetch_json_one, obj_json};

use Kind::{D, V};

pub(crate) const CASE_STUDY: &[Col] = &[
    ("id", V),
    ("title", V),
    ("slug", V),
    ("client", V),
    ("businessType", V),
    ("problem", V),
    ("solution", V),
    ("outcome", V),
    ("metrics", V),
    ("featuredImageUrl", V),
    ("videoUrl", V),
    ("websiteUrl", V),
    ("seoTitle", V),
    ("seoDescription", V),
    ("isPublished", V),
    ("createdAt", D),
    ("updatedAt", D),
    ("thumbnailType", V),
    ("thumbnailUrl", V),
    ("thumbnailVideoUrl", V),
    ("thumbnailAutoplay", V),
    ("videos", V),
    ("galleryImages", V),
];

pub(crate) const REVIEW: &[Col] = &[
    ("id", V),
    ("reviewerName", V),
    ("role", V),
    ("companyName", V),
    ("category", V),
    ("location", V),
    ("quoteEn", V),
    ("quoteBn", V),
    ("websiteUrl", V),
    ("logoUrl", V),
    ("rating", V),
    ("metrics", V),
    ("format", V),
    ("videoProvider", V),
    ("videoDuration", V),
    ("caseStudyId", V),
    ("sortOrder", V),
    ("isFeatured", V),
    ("status", V),
    ("sourceKey", V),
    ("createdAt", D),
    ("updatedAt", D),
    ("thumbnailType", V),
    ("thumbnailUrl", V),
    ("thumbnailVideoUrl", V),
    ("thumbnailAutoplay", V),
    ("videos", V),
    ("galleryImages", V),
];

/// Effective review format from media present (Node
/// deriveEffectiveReviewFormat, constants file).
pub(crate) fn effective_format(row: &Value) -> String {
    let has_video = row["videos"].as_array().is_some_and(|a| !a.is_empty())
        || (row["thumbnailType"].as_str() == Some("video") && !row["thumbnailVideoUrl"].is_null());
    let has_image = !row["thumbnailUrl"].is_null()
        || row["galleryImages"]
            .as_array()
            .is_some_and(|a| !a.is_empty());
    let format = row["format"].as_str().unwrap_or("text");
    match format {
        "video_short" | "video_standard" if has_video => format.to_string(),
        "video_short" | "video_standard" | "image" if has_image => "image".to_string(),
        _ => "text".to_string(),
    }
}

fn review_wire(mut row: Value) -> Value {
    row["effectiveFormat"] = json!(effective_format(&row));
    row
}

pub async fn public_case_studies(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"CaseStudy\" WHERE \"isPublished\" = true \
         ORDER BY \"createdAt\" DESC, id DESC",
        obj_json("", CASE_STUDY)
    );
    fetch_json(conn, &sql, &[]).await
}

pub async fn case_study_by_slug(
    conn: &mut PgConnection,
    slug: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"CaseStudy\" WHERE slug = $1 LIMIT 1",
        obj_json("", CASE_STUDY)
    );
    fetch_json_one(conn, &sql, &[some(slug)]).await
}

pub async fn case_study_by_id(
    conn: &mut PgConnection,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"CaseStudy\" WHERE id = $1 LIMIT 1",
        obj_json("", CASE_STUDY)
    );
    fetch_json_one(conn, &sql, &[some(id)]).await
}

pub async fn list_case_studies(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    q: Option<&str>,
) -> Result<Value, ApiError> {
    let mut binds: Binds = Vec::new();
    let mut where_sql = String::new();
    if let Some(term) = q.map(str::trim).filter(|s| !s.is_empty()) {
        binds.push(some(&dto::like_pattern(term)));
        where_sql = "WHERE (title ILIKE $1 ESCAPE '\\' OR slug ILIKE $1 ESCAPE '\\' \
                     OR client ILIKE $1 ESCAPE '\\')"
            .to_string();
    }
    let total = fetch_count(
        conn,
        &format!("SELECT count(*)::text FROM \"CaseStudy\" {where_sql}"),
        &binds,
    )
    .await?;
    binds.push(some(&limit.to_string()));
    binds.push(some(&((page - 1) * limit).to_string()));
    let sql = format!(
        "SELECT {} FROM \"CaseStudy\" {where_sql} ORDER BY \"createdAt\" DESC, id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("", CASE_STUDY),
        binds.len() - 1,
        binds.len()
    );
    let rows = fetch_json(conn, &sql, &binds).await?;
    Ok(page_envelope(rows, page, limit, total))
}

pub async fn public_reviews(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"ClientReview\" WHERE status = 'published' \
         ORDER BY \"isFeatured\" DESC, \"sortOrder\" ASC, \"createdAt\" DESC, id DESC",
        obj_json("", REVIEW)
    );
    let rows = fetch_json(conn, &sql, &[]).await?;
    Ok(rows.into_iter().map(review_wire).collect())
}

pub async fn review_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"ClientReview\" WHERE id = $1 LIMIT 1",
        obj_json("", REVIEW)
    );
    let row = fetch_json_one(conn, &sql, &[some(id)]).await?;
    Ok(row.map(review_wire))
}

pub async fn list_reviews(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    q: Option<&str>,
    status: Option<&str>,
) -> Result<Value, ApiError> {
    let mut binds: Binds = Vec::new();
    let mut conds: Vec<String> = Vec::new();
    if let Some(s) = status.filter(|s| ["draft", "published"].contains(s)) {
        binds.push(some(s));
        conds.push(format!("status = ${}", binds.len()));
    }
    if let Some(term) = q.map(str::trim).filter(|s| !s.is_empty()) {
        binds.push(some(&dto::like_pattern(term)));
        let n = binds.len();
        conds.push(format!(
            "(\"reviewerName\" ILIKE ${n} ESCAPE '\\' OR \
             \"companyName\" ILIKE ${n} ESCAPE '\\' OR role ILIKE ${n} ESCAPE '\\')"
        ));
    }
    let where_sql = if conds.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conds.join(" AND "))
    };
    let total = fetch_count(
        conn,
        &format!("SELECT count(*)::text FROM \"ClientReview\" {where_sql}"),
        &binds,
    )
    .await?;
    binds.push(some(&limit.to_string()));
    binds.push(some(&((page - 1) * limit).to_string()));
    let sql = format!(
        "SELECT {} FROM \"ClientReview\" {where_sql} ORDER BY \"createdAt\" DESC, id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("", REVIEW),
        binds.len() - 1,
        binds.len()
    );
    let rows = fetch_json(conn, &sql, &binds).await?;
    Ok(page_envelope(
        rows.into_iter().map(review_wire).collect(),
        page,
        limit,
        total,
    ))
}

pub async fn case_study_exists(conn: &mut PgConnection, id: &str) -> Result<bool, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id) FROM \"CaseStudy\" WHERE id = $1 LIMIT 1",
        &[some(id)],
    )
    .await?;
    Ok(row.is_some())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn effective_format_degrades() {
        let v = json!({"format":"video_short","videos":[],"thumbnailType":"image",
            "thumbnailVideoUrl":null,"thumbnailUrl":"x","galleryImages":[]});
        assert_eq!(effective_format(&v), "image");
        let v = json!({"format":"video_short","videos":[1],"thumbnailType":"image",
            "thumbnailVideoUrl":null,"thumbnailUrl":null,"galleryImages":[]});
        assert_eq!(effective_format(&v), "video_short");
        let v = json!({"format":"image","videos":[],"thumbnailType":"image",
            "thumbnailVideoUrl":null,"thumbnailUrl":null,"galleryImages":[]});
        assert_eq!(effective_format(&v), "text");
    }
}
