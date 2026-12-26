//! Content SQL helpers + blog legs (wave 9 lane C). Node
//! evidence: main 69d487c blog.drizzle.ts/blog.writes.drizzle.ts.
//! Case/review/landing legs: repo_studies.rs / repo_landing.rs.
//! No live-DB proof yet — compile/unit only.

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto;
use crate::error::ApiError;
use crate::rowjson::{
    Col, Kind, fetch_count, fetch_json, fetch_json_one, joined_json, new_id, obj_json, wall_now,
};
use ecomate_core::error::HttpError;

use Kind::{D, V};

pub(crate) type Binds = Vec<Option<String>>;

pub(crate) fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

pub(crate) fn bind_value(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => Some(other.to_string()),
    }
}

/// Fetch one JSON row; 23505 -> Node conflict message.
pub(crate) async fn fetch_one_conflict(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
    conflict: &str,
) -> Result<Option<Value>, ApiError> {
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b.as_deref());
    }
    match q.fetch_optional(conn).await {
        Ok(row) => Ok(row),
        Err(e) => {
            let code = e
                .as_database_error()
                .and_then(|d| d.code())
                .map(|c| c.into_owned());
            if code.as_deref() == Some("23505") {
                Err(ApiError(HttpError::conflict(conflict.to_string())))
            } else {
                tracing::error!(error = %e, "content query failed");
                Err(ApiError(HttpError::internal()))
            }
        }
    }
}

pub(crate) fn cast_for(field: &str) -> &'static str {
    match field {
        "metrics" | "videos" | "galleryImages" | "value" => "::jsonb",
        "galleryUrls" => "::text[]",
        "sortOrder" | "rating" | "readTime" | "version" => "::int",
        "isPublished" | "isFeatured" | "isActive" | "thumbnailAutoplay" => "::boolean",
        "publishedAt" | "deletedAt" | "createdAt" | "updatedAt" => "::timestamp",
        _ => "",
    }
}

/// Bind placeholder for one field. galleryUrls is a text[]
/// column but travels as a JSON array bind: casting the JSON text
/// '[]' to text[] is invalid Postgres array syntax (blog create
/// 500 root), so expand via jsonb_array_elements_text instead.
pub(crate) fn placeholder_for(field: &str, index: usize) -> String {
    if field == "galleryUrls" {
        format!("ARRAY(SELECT jsonb_array_elements_text(${index}::jsonb))")
    } else {
        format!("${index}{}", cast_for(field))
    }
}

/// INSERT row from (field, value) pairs + id/timestamps.
pub(crate) async fn insert_row(
    conn: &mut PgConnection,
    table: &str,
    fields: &[(String, Value)],
    cols: &[Col],
    conflict: &str,
) -> Result<Value, ApiError> {
    let now = wall_now();
    let mut names: Vec<String> = vec!["id".into()];
    let mut binds: Binds = vec![some(&new_id())];
    for (name, value) in fields {
        names.push(name.clone());
        binds.push(bind_value(value));
    }
    names.push("createdAt".into());
    binds.push(some(&now));
    names.push("updatedAt".into());
    binds.push(some(&now));
    let col_list = names
        .iter()
        .map(|n| format!("\"{n}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = names
        .iter()
        .enumerate()
        .map(|(i, n)| placeholder_for(n, i + 1))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "INSERT INTO \"{table}\" ({col_list}) VALUES ({placeholders}) RETURNING {}",
        obj_json("", cols)
    );
    match fetch_one_conflict(conn, &sql, &binds, conflict).await? {
        Some(row) => Ok(row),
        None => Err(ApiError(HttpError::internal())),
    }
}

/// UPDATE row by id from (field, value) pairs; None when missing.
pub(crate) async fn update_row(
    conn: &mut PgConnection,
    table: &str,
    id: &str,
    fields: &[(String, Value)],
    cols: &[Col],
    conflict: &str,
) -> Result<Option<Value>, ApiError> {
    let mut sets: Vec<String> = Vec::new();
    let mut binds: Binds = Vec::new();
    for (name, value) in fields {
        binds.push(bind_value(value));
        sets.push(format!(
            "\"{name}\" = {}",
            placeholder_for(name, binds.len())
        ));
    }
    binds.push(some(&wall_now()));
    sets.push(format!("\"updatedAt\" = ${}::timestamp", binds.len()));
    binds.push(some(id));
    let sql = format!(
        "UPDATE \"{table}\" SET {} WHERE id = ${} RETURNING {}",
        sets.join(", "),
        binds.len(),
        obj_json("", cols)
    );
    fetch_one_conflict(conn, &sql, &binds, conflict).await
}

pub(crate) async fn delete_row(
    conn: &mut PgConnection,
    table: &str,
    id: &str,
) -> Result<bool, ApiError> {
    let sql =
        format!("DELETE FROM \"{table}\" WHERE id = $1 RETURNING jsonb_build_object('id', id)");
    Ok(fetch_json_one(conn, &sql, &[some(id)]).await?.is_some())
}

pub(crate) fn page_envelope(data: Vec<Value>, page: i64, limit: i64, total: i64) -> Value {
    json!({
        "data": data,
        "meta": {
            "page": page, "limit": limit, "total": total,
            "totalPages": ((total + limit - 1) / limit).max(1),
        }
    })
}

// ── Blog ──────────────────────────────────────────────────────────

pub(crate) const POST: &[Col] = &[
    ("id", V),
    ("titleEn", V),
    ("titleBn", V),
    ("slug", V),
    ("excerptEn", V),
    ("excerptBn", V),
    ("contentEn", V),
    ("contentBn", V),
    ("author", V),
    ("categoryId", V),
    ("featuredImageUrl", V),
    ("videoUrl", V),
    ("galleryUrls", V),
    ("thumbnailType", V),
    ("thumbnailUrl", V),
    ("thumbnailVideoUrl", V),
    ("thumbnailAutoplay", V),
    ("videos", V),
    ("galleryImages", V),
    ("readTime", V),
    ("status", V),
    ("publishedAt", D),
    ("seoTitleEn", V),
    ("seoTitleBn", V),
    ("seoDescEn", V),
    ("seoDescBn", V),
    ("canonicalUrl", V),
    ("deletedAt", D),
    ("createdAt", D),
    ("updatedAt", D),
];

pub(crate) const CATEGORY: &[Col] = &[
    ("id", V),
    ("nameEn", V),
    ("nameBn", V),
    ("descEn", V),
    ("descBn", V),
    ("slug", V),
    ("parentId", V),
    ("sortOrder", V),
    ("createdAt", D),
    ("updatedAt", D),
];

pub(crate) const TAG: &[Col] = &[
    ("id", V),
    ("nameEn", V),
    ("nameBn", V),
    ("slug", V),
    ("createdAt", D),
    ("updatedAt", D),
];

fn post_obj() -> String {
    format!(
        "({} || jsonb_build_object('category', {}, 'tags', \
         COALESCE((SELECT jsonb_agg({} ORDER BY t.\"nameEn\" ASC, t.id ASC) \
         FROM \"BlogPostTag\" pt JOIN \"BlogTag\" t ON t.id = pt.\"tagId\" \
         WHERE pt.\"postId\" = p.id), '[]'::jsonb)))",
        obj_json("p.", POST),
        joined_json("c.", CATEGORY),
        obj_json("t.", TAG),
    )
}

const POST_FROM: &str =
    "FROM \"BlogPost\" p LEFT JOIN \"BlogCategory\" c ON c.id = p.\"categoryId\"";

pub(crate) fn post_wire(mut row: Value) -> Value {
    let status = row["status"].as_str().unwrap_or_default().to_string();
    let published = row["publishedAt"].as_str().map(str::to_string);
    let now = format!("{}Z", wall_now());
    row["effectiveStatus"] = json!(dto::effective_status(&status, published.as_deref(), &now));
    row
}

fn visible(now_placeholder: &str) -> String {
    format!(
        "p.\"deletedAt\" IS NULL AND (p.status = 'published' OR \
         (p.status = 'scheduled' AND p.\"publishedAt\" IS NOT NULL \
         AND p.\"publishedAt\" <= {now_placeholder}::timestamp))"
    )
}

pub async fn public_blog_list(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    category: Option<&str>,
    tag: Option<&str>,
    search: Option<&str>,
) -> Result<Value, ApiError> {
    let mut binds: Binds = vec![some(&wall_now())];
    let mut where_sql = visible("$1");
    if let Some(cat) = category.filter(|s| !s.trim().is_empty()) {
        binds.push(some(cat));
        where_sql += &format!(
            " AND EXISTS (SELECT 1 FROM \"BlogCategory\" fc \
             WHERE fc.id = p.\"categoryId\" AND fc.slug = ${})",
            binds.len()
        );
    }
    if let Some(tag) = tag.filter(|s| !s.trim().is_empty()) {
        binds.push(some(tag));
        where_sql += &format!(
            " AND EXISTS (SELECT 1 FROM \"BlogPostTag\" ft \
             JOIN \"BlogTag\" tg ON tg.id = ft.\"tagId\" \
             WHERE ft.\"postId\" = p.id AND tg.slug = ${})",
            binds.len()
        );
    }
    if let Some(term) = search.map(str::trim).filter(|s| !s.is_empty()) {
        binds.push(some(&dto::like_pattern(term)));
        let n = binds.len();
        where_sql += &format!(
            " AND (p.\"titleEn\" ILIKE ${n} ESCAPE '\\' OR p.\"titleBn\" ILIKE ${n} ESCAPE '\\' \
             OR p.\"excerptEn\" ILIKE ${n} ESCAPE '\\' OR p.\"excerptBn\" ILIKE ${n} ESCAPE '\\')"
        );
    }
    let total = fetch_count(
        conn,
        &format!("SELECT count(*)::text FROM \"BlogPost\" p WHERE {where_sql}"),
        &binds,
    )
    .await?;
    binds.push(some(&limit.to_string()));
    binds.push(some(&((page - 1) * limit).to_string()));
    let sql = format!(
        "SELECT {} {POST_FROM} WHERE {where_sql} \
         ORDER BY p.\"publishedAt\" DESC NULLS LAST, p.\"createdAt\" DESC, p.id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        post_obj(),
        binds.len() - 1,
        binds.len()
    );
    let rows = fetch_json(conn, &sql, &binds).await?;
    Ok(page_envelope(
        rows.into_iter().map(post_wire).collect(),
        page,
        limit,
        total,
    ))
}

pub async fn public_blog_by_slug(
    conn: &mut PgConnection,
    slug: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} {POST_FROM} WHERE p.slug = $1 AND {} LIMIT 1",
        post_obj(),
        visible("$2")
    );
    let row = fetch_json_one(conn, &sql, &[some(slug), some(&wall_now())]).await?;
    Ok(row.map(post_wire))
}

pub async fn public_blog_categories(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let vis = visible("$1");
    let sql = format!(
        "SELECT jsonb_build_object('id', c.id, 'nameEn', c.\"nameEn\", 'nameBn', c.\"nameBn\", \
         'slug', c.slug, 'parentId', c.\"parentId\", 'sortOrder', c.\"sortOrder\", \
         'postCount', (SELECT count(*) FROM \"BlogPost\" p \
         WHERE p.\"categoryId\" = c.id AND {vis})) \
         FROM \"BlogCategory\" c \
         WHERE EXISTS (SELECT 1 FROM \"BlogPost\" p WHERE p.\"categoryId\" = c.id AND {vis}) \
         ORDER BY c.\"sortOrder\" ASC, c.\"nameEn\" ASC, c.id ASC"
    );
    fetch_json(conn, &sql, &[some(&wall_now())]).await
}

#[allow(clippy::too_many_arguments)]
pub async fn admin_blog_list(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    status: Option<&str>,
    search: Option<&str>,
    category_id: Option<&str>,
    tag_id: Option<&str>,
    include_deleted: bool,
) -> Result<Value, ApiError> {
    let mut binds: Binds = Vec::new();
    let mut conds: Vec<String> = Vec::new();
    if !include_deleted {
        conds.push("p.\"deletedAt\" IS NULL".into());
    }
    if let Some(s) = status.filter(|s| ["draft", "scheduled", "published", "archived"].contains(s))
    {
        binds.push(some(s));
        conds.push(format!("p.status = ${}", binds.len()));
    }
    if let Some(cat) = category_id.filter(|s| !s.is_empty()) {
        binds.push(some(cat));
        conds.push(format!("p.\"categoryId\" = ${}", binds.len()));
    }
    if let Some(tag) = tag_id.filter(|s| !s.is_empty()) {
        binds.push(some(tag));
        conds.push(format!(
            "EXISTS (SELECT 1 FROM \"BlogPostTag\" ft \
             WHERE ft.\"postId\" = p.id AND ft.\"tagId\" = ${})",
            binds.len()
        ));
    }
    if let Some(term) = search.map(str::trim).filter(|s| !s.is_empty()) {
        binds.push(some(&dto::like_pattern(term)));
        let n = binds.len();
        conds.push(format!(
            "(p.\"titleEn\" ILIKE ${n} ESCAPE '\\' OR p.\"titleBn\" ILIKE ${n} ESCAPE '\\' \
             OR p.slug ILIKE ${n} ESCAPE '\\')"
        ));
    }
    let where_sql = if conds.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conds.join(" AND "))
    };
    let total = fetch_count(
        conn,
        &format!("SELECT count(*)::text FROM \"BlogPost\" p {where_sql}"),
        &binds,
    )
    .await?;
    binds.push(some(&limit.to_string()));
    binds.push(some(&((page - 1) * limit).to_string()));
    let sql = format!(
        "SELECT {} {POST_FROM} {where_sql} ORDER BY p.\"updatedAt\" DESC, p.id DESC \
         LIMIT ${}::int OFFSET ${}::int",
        post_obj(),
        binds.len() - 1,
        binds.len()
    );
    let rows = fetch_json(conn, &sql, &binds).await?;
    Ok(page_envelope(
        rows.into_iter().map(post_wire).collect(),
        page,
        limit,
        total,
    ))
}

pub async fn blog_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!("SELECT {} {POST_FROM} WHERE p.id = $1 LIMIT 1", post_obj());
    let row = fetch_json_one(conn, &sql, &[some(id)]).await?;
    Ok(row.map(post_wire))
}

pub async fn set_post_tags(
    conn: &mut PgConnection,
    post_id: &str,
    tag_ids: &[String],
) -> Result<(), ApiError> {
    fetch_json(
        conn,
        "DELETE FROM \"BlogPostTag\" WHERE \"postId\" = $1 \
         RETURNING jsonb_build_object('id', id)",
        &[some(post_id)],
    )
    .await?;
    for tag_id in tag_ids {
        fetch_json_one(
            conn,
            "INSERT INTO \"BlogPostTag\" (id, \"postId\", \"tagId\", \"createdAt\") \
             VALUES ($1, $2, $3, $4::timestamp) RETURNING jsonb_build_object('id', id)",
            &[
                some(&new_id()),
                some(post_id),
                some(tag_id),
                some(&wall_now()),
            ],
        )
        .await?;
    }
    Ok(())
}

pub async fn soft_delete_post(conn: &mut PgConnection, id: &str) -> Result<bool, ApiError> {
    let now = wall_now();
    let row = fetch_json_one(
        conn,
        "UPDATE \"BlogPost\" SET \"deletedAt\" = $1::timestamp, \
         \"updatedAt\" = $1::timestamp WHERE id = $2 \
         RETURNING jsonb_build_object('id', id)",
        &[some(&now), some(id)],
    )
    .await?;
    Ok(row.is_some())
}

pub async fn list_categories(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('postCount', \
         (SELECT count(*) FROM \"BlogPost\" p WHERE p.\"categoryId\" = c.id))) \
         FROM \"BlogCategory\" c ORDER BY c.\"sortOrder\" ASC, c.\"nameEn\" ASC, c.id ASC",
        obj_json("c.", CATEGORY)
    );
    fetch_json(conn, &sql, &[]).await
}

pub async fn list_tags(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT ({} || jsonb_build_object('postCount', \
         (SELECT count(*) FROM \"BlogPostTag\" pt WHERE pt.\"tagId\" = t.id))) \
         FROM \"BlogTag\" t ORDER BY t.\"nameEn\" ASC, t.id ASC",
        obj_json("t.", TAG)
    );
    fetch_json(conn, &sql, &[]).await
}
