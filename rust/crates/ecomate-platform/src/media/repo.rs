//! Media SQL legs (platform DB). SQL mirrors Node media.drizzle.ts
//! (main 69d487c): "MediaAsset" rows, byteSize ::text, dates UTC
//! ISO, tags text[]. `objectKey` selected only for delete/content/
//! avatar legs and never returned to clients. Storage setting read
//! selects driver/localPath scalars only — unknown stored keys
//! (credential-adjacent) stay in the DB.

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::{self, ListParams};
use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_json, fetch_json_one};

/// View columns (no objectKey) as one jsonb object.
fn view_obj() -> String {
    "jsonb_build_object(\
     'id', id, 'originalFilename', \"originalFilename\", \
     'mimeType', \"mimeType\", 'byteSize', \"byteSize\"::text, \
     'checksumSha256', \"checksumSha256\", 'width', width, \
     'height', height, 'folder', folder, 'tags', to_jsonb(tags), \
     'driver', driver, 'uploadedByUserId', \"uploadedByUserId\", \
     'createdAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', \
       'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
     'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', \
       'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))"
        .to_string()
}

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Operator list page + total (Node listMediaAssets).
pub async fn list(conn: &mut PgConnection, p: &ListParams) -> Result<Value, ApiError> {
    let mut where_parts: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = Vec::new();
    if !p.q.is_empty() {
        binds.push(Some(dto::like_pattern(&p.q)));
        where_parts.push(format!(
            "(\"originalFilename\" ILIKE ${} ESCAPE '\\' OR EXISTS \
             (SELECT 1 FROM unnest(tags) AS t WHERE t ILIKE ${} ESCAPE '\\'))",
            binds.len(),
            binds.len()
        ));
    }
    if let Some(mimes) = &p.mime_filter {
        if mimes.is_empty() {
            where_parts.push("FALSE".into());
        } else {
            let placeholders: Vec<String> = mimes
                .iter()
                .map(|m| {
                    binds.push(Some(m.clone()));
                    format!("${}", binds.len())
                })
                .collect();
            where_parts.push(format!("\"mimeType\" IN ({})", placeholders.join(", ")));
        }
    }
    if let Some(folder) = &p.folder {
        binds.push(Some(folder.clone()));
        where_parts.push(format!("folder = ${}", binds.len()));
    }
    let where_sql = if where_parts.is_empty() {
        String::new()
    } else {
        format!("WHERE {} ", where_parts.join(" AND "))
    };
    let count_sql = format!("SELECT count(*)::text FROM \"MediaAsset\" {where_sql}");
    let total: String = {
        let mut q = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(count_sql.as_str()));
        for b in &binds {
            q = q.bind(b.as_deref());
        }
        q.fetch_one(&mut *conn).await.map_err(db_err)?
    };
    let limit_at = binds.len() + 1;
    let offset_at = binds.len() + 2;
    let sql = format!(
        "SELECT {} FROM \"MediaAsset\" {where_sql}\
         ORDER BY \"createdAt\" DESC, id DESC LIMIT ${limit_at} OFFSET ${offset_at}",
        view_obj()
    );
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql.as_str()));
    for b in &binds {
        q = q.bind(b.as_deref());
    }
    let rows = q
        .bind(p.limit)
        .bind(p.offset)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let base = dto::public_base_url();
    Ok(json!({
        "items": rows.iter().map(|r| dto::view_of(r, &base)).collect::<Vec<_>>(),
        "total": total.parse::<i64>().unwrap_or(0),
        "limit": p.limit,
        "offset": p.offset,
    }))
}

pub async fn detail(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"MediaAsset\" WHERE id::text = $1::text LIMIT 1",
        view_obj()
    );
    let row = fetch_json_one(conn, &sql, &[some(id)]).await?;
    Ok(row.map(|r| dto::view_of(&r, &dto::public_base_url())))
}

/// Distinct folders sorted; service prepends root '' (deduped).
pub async fn folders(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let rows = fetch_json(
        conn,
        "SELECT to_jsonb(folder) FROM \"MediaAsset\" \
         GROUP BY folder ORDER BY folder ASC",
        &[],
    )
    .await?;
    let mut out: Vec<Value> = vec![json!("")];
    for row in rows {
        if row.as_str() != Some("") {
            out.push(row);
        }
    }
    Ok(Value::Array(out))
}

/// Stats: groupBy mimeType + distinct folder count (Node statsOf).
pub async fn stats(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let groups = fetch_json(
        conn,
        "SELECT jsonb_build_object('mimeType', \"mimeType\", \
         'files', count(*)::text, 'bytes', sum(\"byteSize\")::text) \
         FROM \"MediaAsset\" GROUP BY \"mimeType\" ORDER BY \"mimeType\" ASC",
        &[],
    )
    .await?;
    // folders() always lists the root "" plus each distinct
    // non-empty folder; the stat must count the same set
    // (was: distinct only, so 2 shown vs Folders=1).
    let folder_count = crate::rowjson::fetch_count(
        conn,
        "SELECT (count(DISTINCT folder) FILTER (WHERE folder <> '') + 1)::text \
         FROM \"MediaAsset\"",
        &[],
    )
    .await?;
    let mut by_kind = json!({
        "image": {"files": 0, "bytes": 0},
        "video": {"files": 0, "bytes": 0},
        "audio": {"files": 0, "bytes": 0},
        "document": {"files": 0, "bytes": 0},
        "archive": {"files": 0, "bytes": 0},
        "other": {"files": 0, "bytes": 0},
    });
    let (mut total_files, mut total_bytes) = (0i64, 0i64);
    for g in &groups {
        let kind = dto::kind_of_mime(g["mimeType"].as_str().unwrap_or_default()).unwrap_or("other");
        let files = g["files"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let bytes = g["bytes"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        by_kind[kind]["files"] = json!(by_kind[kind]["files"].as_i64().unwrap_or(0) + files);
        by_kind[kind]["bytes"] = json!(by_kind[kind]["bytes"].as_i64().unwrap_or(0) + bytes);
        total_files += files;
        total_bytes += bytes;
    }
    Ok(json!({
        "totalFiles": total_files,
        "totalBytes": total_bytes,
        "byKind": by_kind,
        "folderCount": folder_count,
        "folders": folder_count,
    }))
}

/// Usage refs (Node usageRefsOf): branding logo/favicon + landing
/// content rows whose JSON contains contentUrl or the asset id.
/// None = asset missing.
pub async fn usage(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let Some(row) = detail(conn, id).await? else {
        return Ok(None);
    };
    let content_url = row["contentUrl"].as_str().unwrap_or_default().to_string();
    let branding = fetch_json_one(
        conn,
        "SELECT value FROM \"PlatformSetting\" WHERE key = 'branding' LIMIT 1",
        &[],
    )
    .await?;
    let content = fetch_json(
        conn,
        "SELECT jsonb_build_object('section', section, 'key', key, \
         'locale', locale, 'value', value) FROM \"LandingContent\" \
         ORDER BY section ASC, key ASC, locale ASC",
        &[],
    )
    .await?;
    let matches = |v: &Value| {
        v.as_str()
            .is_some_and(|s| s.contains(&content_url) || s.contains(id))
    };
    let mut refs: Vec<Value> = Vec::new();
    if let Some(b) = &branding {
        if matches(&b["logoUrl"]) {
            refs.push(json!({"type": "branding", "label": "Branding logo"}));
        }
        if matches(&b["faviconUrl"]) {
            refs.push(json!({"type": "branding", "label": "Branding favicon"}));
        }
    }
    for row in &content {
        let haystack = row["value"].to_string();
        if haystack.contains(&content_url) || haystack.contains(id) {
            let (section, key, locale) = (
                row["section"].as_str().unwrap_or_default(),
                row["key"].as_str().unwrap_or_default(),
                row["locale"].as_str().unwrap_or_default(),
            );
            refs.push(json!({
                "type": "landing-content",
                "label": format!("Landing · {section} / {key} ({locale})"),
                "section": section, "key": key, "locale": locale,
            }));
        }
    }
    Ok(Some(Value::Array(refs)))
}

/// Single-field update (rename/move/tags); None = row missing.
/// `column` is a compile-time constant, never request input.
pub async fn update_field(
    conn: &mut PgConnection,
    id: &str,
    column: &str,
    value: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "UPDATE \"MediaAsset\" SET \"{column}\" = $2, \"updatedAt\" = now() \
         WHERE id::text = $1::text RETURNING {}",
        view_obj()
    );
    let row = fetch_json_one(conn, &sql, &[some(id), some(value)]).await?;
    Ok(row.map(|r| dto::view_of(&r, &dto::public_base_url())))
}

pub async fn update_tags(
    conn: &mut PgConnection,
    id: &str,
    tags: &[String],
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "UPDATE \"MediaAsset\" SET tags = $2::text[], \"updatedAt\" = now() \
         WHERE id::text = $1::text RETURNING {}",
        view_obj()
    );
    let row: Option<Value> = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(tags)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| dto::view_of(&r, &dto::public_base_url())))
}

/// Delete row + clear avatars pointing at its object, atomically
/// (Node deleteMediaAssetAndClearAvatar). Returns (driver,
/// objectKey) for the post-commit best-effort object delete;
/// None = asset missing.
pub async fn delete_row(
    conn: &mut PgConnection,
    id: &str,
) -> Result<Option<(String, String)>, ApiError> {
    let row = fetch_json_one(
        conn,
        "DELETE FROM \"MediaAsset\" WHERE id::text = $1::text \
         RETURNING jsonb_build_object('driver', driver, 'objectKey', \"objectKey\")",
        &[some(id)],
    )
    .await?;
    let Some(row) = row else { return Ok(None) };
    let object_key = row["objectKey"].as_str().unwrap_or_default().to_string();
    sqlx::query(
        "UPDATE \"PlatformUser\" SET \"avatarKey\" = NULL, \"updatedAt\" = now() \
         WHERE \"avatarKey\" = $1",
    )
    .bind(&object_key)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(Some((
        row["driver"].as_str().unwrap_or_default().to_string(),
        object_key,
    )))
}

/// Content row for public/avatar serve: (driver, objectKey,
/// mimeType, originalFilename). objectKey stays server-side.
pub async fn content_row(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    fetch_json_one(
        conn,
        "SELECT jsonb_build_object('driver', driver, \
         'objectKey', \"objectKey\", 'mimeType', \"mimeType\", \
         'originalFilename', \"originalFilename\") \
         FROM \"MediaAsset\" WHERE id::text = $1::text LIMIT 1",
        &[some(id)],
    )
    .await
}

/// Avatar row by capability key: user avatarKey must equal `key`
/// (checked in SQL so the key value never leaves the DB), then
/// the asset whose objectKey is that key (Node getAvatarContent).
pub async fn avatar_row(
    conn: &mut PgConnection,
    user_id: &str,
    key: &str,
) -> Result<Option<Value>, ApiError> {
    fetch_json_one(
        conn,
        "SELECT jsonb_build_object('driver', m.driver, \
         'objectKey', m.\"objectKey\", 'mimeType', m.\"mimeType\", \
         'originalFilename', m.\"originalFilename\") \
         FROM \"PlatformUser\" u \
         JOIN \"MediaAsset\" m ON m.\"objectKey\" = u.\"avatarKey\" \
         WHERE u.id::text = $1::text AND u.\"avatarKey\" = $2 LIMIT 1",
        &[some(user_id), some(key)],
    )
    .await
}

/// Stored storage scalars (driver/localPath string-typed only).
pub async fn stored_settings(
    conn: &mut PgConnection,
) -> Result<(Option<String>, Option<String>), ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object(\
         'driver', CASE WHEN jsonb_typeof(value->'driver') = 'string' \
           THEN value->>'driver' END, \
         'localPath', CASE WHEN jsonb_typeof(value->'localPath') = 'string' \
           THEN value->>'localPath' END) \
         FROM \"PlatformSetting\" WHERE key = 'media' LIMIT 1",
        &[],
    )
    .await?;
    Ok(match row {
        Some(r) => (
            r["driver"].as_str().map(str::to_string),
            r["localPath"].as_str().map(str::to_string),
        ),
        None => (None, None),
    })
}

/// Storage-settings jsonb-merge upsert (Node upsertMediaSettings):
/// unknown stored keys preserved in DB, never selected. Returns
/// the after scalars. `local_path`: None = keep, Some(None) =
/// clear, Some(Some(p)) = set (already trimmed by caller).
pub async fn upsert_settings(
    conn: &mut PgConnection,
    driver: Option<&str>,
    local_path: Option<Option<&str>>,
) -> Result<(Option<String>, Option<String>), ApiError> {
    let mut patch = json!({});
    if let Some(driver) = driver {
        patch["driver"] = json!(driver);
    }
    if let Some(Some(path)) = local_path {
        patch["localPath"] = json!(path);
    }
    let clear = matches!(local_path, Some(None));
    let row = fetch_json_one(
        conn,
        "WITH upserted AS (\
           INSERT INTO \"PlatformSetting\" (key, value, \"updatedAt\") \
           VALUES ('media', $1::jsonb, now()) \
           ON CONFLICT (key) DO UPDATE SET value = \
             (CASE WHEN $2::boolean THEN \
                (CASE WHEN jsonb_typeof(\"PlatformSetting\".value) = 'object' \
                 THEN \"PlatformSetting\".value ELSE '{}'::jsonb END) - 'localPath' \
              ELSE \
                (CASE WHEN jsonb_typeof(\"PlatformSetting\".value) = 'object' \
                 THEN \"PlatformSetting\".value ELSE '{}'::jsonb END) END) \
             || $1::jsonb, \"updatedAt\" = now() RETURNING value) \
         SELECT jsonb_build_object(\
           'driver', CASE WHEN jsonb_typeof(v->'driver') = 'string' \
             THEN v->>'driver' END, \
           'localPath', CASE WHEN jsonb_typeof(v->'localPath') = 'string' \
             THEN v->>'localPath' END) \
         FROM (SELECT value AS v FROM upserted) s",
        &[
            some(&patch.to_string()),
            some(if clear { "true" } else { "false" }),
        ],
    )
    .await?;
    Ok(match row {
        Some(r) => (
            r["driver"].as_str().map(str::to_string),
            r["localPath"].as_str().map(str::to_string),
        ),
        None => (None, None),
    })
}

/// Tenant gate for tenant-media proxy (Node tenantSlugById).
pub async fn tenant_slug(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<String>, ApiError> {
    let row = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('slug', slug) FROM \"Tenant\" \
         WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    Ok(row.and_then(|r| r["slug"].as_str().map(str::to_string)))
}

/// Insert one MediaAsset row (Node insertMediaAsset); returns
/// the view (objectKey never in the returned shape).
#[allow(clippy::too_many_arguments)]
pub async fn insert_asset(
    conn: &mut PgConnection,
    id: &str,
    object_key: &str,
    driver: &str,
    filename: &str,
    mime: &str,
    byte_size: i64,
    checksum: &str,
    width: Option<i64>,
    height: Option<i64>,
    folder: &str,
    tags: &[String],
    uploaded_by: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "INSERT INTO \"MediaAsset\" (id, \"objectKey\", driver, \
         \"originalFilename\", \"mimeType\", \"byteSize\", \
         \"checksumSha256\", width, height, folder, tags, \
         \"uploadedByUserId\", \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, $2, $3, $4, $5, $6::bigint, $7, \
         $8::integer, $9::integer, $10, $11::text[], $12::uuid, \
         now(), now()) RETURNING {}",
        view_obj()
    );
    let row: Value = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(object_key)
        .bind(driver)
        .bind(filename)
        .bind(mime)
        .bind(byte_size)
        .bind(checksum)
        .bind(width)
        .bind(height)
        .bind(folder)
        .bind(tags)
        .bind(uploaded_by)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(dto::view_of(&row, &dto::public_base_url()))
}
