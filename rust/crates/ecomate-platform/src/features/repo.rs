//! Features SQL over "Feature" (+ "AddOn" on convert). Column set
//! from DDL-VERIFICATION platform schema; kind is the
//! "FeatureKind" enum, emitted in API vocabulary by handlers.

use serde_json::Value;
use sqlx::PgConnection;

use super::dto::{ConvertDto, FeaturePatch, slugify_key};
use crate::error::ApiError;
use crate::rowjson::{db_err, fetch_json, fetch_json_one, new_id, wall_now};
use ecomate_core::error::HttpError;

const FEATURE_JSON: &str = r#"jsonb_build_object(
    'key', f.key, 'name', f.name, 'description', f.description,
    'category', f.category, 'dependencies', to_jsonb(f.dependencies),
    'unit', f.unit, 'isActive', f."isActive", 'sortOrder', f."sortOrder",
    'kind', f.kind::text, 'scope', f.scope,
    'withoutAccess', f."withoutAccess", 'addOnId', f."addOnId",
    'createdAt', to_char(f."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(f."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

const ADDON_JSON: &str = r#"jsonb_build_object(
    'id', a.id, 'slug', a.slug, 'name', a.name,
    'description', a.description,
    'price', CASE WHEN a.price IS NULL THEN NULL ELSE
        regexp_replace(regexp_replace(a.price::text,
            '(\.[0-9]*[1-9])0+$', '\1'), '\.0+$', '') END,
    'currency', a.currency, 'interval', a.interval::text,
    'intervalDays', a."intervalDays", 'features', to_jsonb(a.features),
    'limits', a.limits, 'isActive', a."isActive",
    'isPublic', a."isPublic", 'sortOrder', a."sortOrder",
    'metering', a.metering,
    'createdAt', to_char(a."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(a."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

pub async fn list_features(
    conn: &mut PgConnection,
    kind_db: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {FEATURE_JSON} AS j FROM "Feature" f
           WHERE ($1::text IS NULL OR f.kind = $1::"FeatureKind")
           ORDER BY f.category ASC, f."sortOrder" ASC, f.key ASC"#
    );
    fetch_json(conn, &sql, &[kind_db.map(str::to_string)]).await
}

pub async fn feature_by_key(conn: &mut PgConnection, key: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(r#"SELECT {FEATURE_JSON} AS j FROM "Feature" f WHERE f.key = $1 LIMIT 1"#);
    fetch_json_one(conn, &sql, &[some(key)]).await
}

async fn addon_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    // AddOn.id is uuid-shaped; cast the text bind explicitly.
    let sql =
        format!(r#"SELECT {ADDON_JSON} AS j FROM "AddOn" a WHERE a.id::text = $1::text LIMIT 1"#);
    fetch_json_one(conn, &sql, &[some(id)]).await
}

/// PATCH one feature; returns the updated row (None = unknown key).
pub async fn update_feature(
    conn: &mut PgConnection,
    key: &str,
    patch: &FeaturePatch,
) -> Result<Option<Value>, ApiError> {
    if feature_by_key(conn, key).await?.is_none() {
        return Ok(None);
    }
    // Column names are compile-time constants; values are binds.
    let mut sets: Vec<String> = Vec::new();
    let mut binds: Vec<Option<String>> = Vec::new();
    let mut push = |sets: &mut Vec<String>, expr: String, bind: Option<String>| {
        binds.push(bind);
        sets.push(expr.replace("{n}", &binds.len().to_string()));
    };
    if let Some(v) = &patch.name {
        push(&mut sets, "name = ${n}".into(), some(v));
    }
    if let Some(v) = &patch.description {
        push(&mut sets, "description = ${n}".into(), v.clone());
    }
    if let Some(v) = &patch.category {
        push(&mut sets, "category = ${n}".into(), some(v));
    }
    if let Some(v) = &patch.unit {
        push(&mut sets, "unit = ${n}".into(), v.clone());
    }
    if let Some(v) = &patch.scope {
        push(&mut sets, "scope = ${n}".into(), v.clone());
    }
    if let Some(v) = &patch.without_access {
        push(&mut sets, "\"withoutAccess\" = ${n}".into(), v.clone());
    }
    if let Some(v) = patch.kind {
        push(&mut sets, "kind = ${n}::\"FeatureKind\"".into(), some(v));
    }
    let now = wall_now();
    binds.push(some(&now));
    sets.push(format!("\"updatedAt\" = ${}::timestamp", binds.len()));
    binds.push(some(key));
    let sql = format!(
        "UPDATE \"Feature\" SET {} WHERE key = ${}",
        sets.join(", "),
        binds.len()
    );
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
    for b in &binds {
        q = q.bind(b.as_deref());
    }
    q.execute(&mut *conn).await.map_err(db_err)?;

    // Typed columns (bool/int/text[]) updated in the same tx.
    if patch.is_active.is_some() || patch.sort_order.is_some() || patch.dependencies.is_some() {
        sqlx::query(
            r#"UPDATE "Feature" SET
                 "isActive" = COALESCE($2, "isActive"),
                 "sortOrder" = COALESCE($3, "sortOrder"),
                 dependencies = COALESCE($4, dependencies)
               WHERE key = $1"#,
        )
        .bind(key)
        .bind(patch.is_active)
        .bind(patch.sort_order.map(|n| n as i32))
        .bind(patch.dependencies.clone())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    feature_by_key(conn, key).await
}

/// Bulk kind classification, atomic: every key must exist.
/// Returns updated feature rows in key order.
pub async fn bulk_kind(
    conn: &mut PgConnection,
    items: &[(String, &'static str)],
) -> Result<Vec<Value>, ApiError> {
    let mut out = Vec::with_capacity(items.len());
    for (key, kind) in items {
        let row: Option<(String,)> = sqlx::query_as(
            r#"UPDATE "Feature" SET kind = $2::"FeatureKind",
                 "updatedAt" = $3::timestamp
               WHERE key = $1 RETURNING key"#,
        )
        .bind(key)
        .bind(kind)
        .bind(wall_now())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if row.is_none() {
            return Err(ApiError(HttpError::not_found(format!(
                "Feature {key} not found"
            ))));
        }
        if let Some(feature) = feature_by_key(conn, key).await? {
            out.push(feature);
        }
    }
    Ok(out)
}

/// Convert a feature to an add-on: create the "AddOn" row (slug
/// unique — suffix -2/-3 on collision), link Feature.addOnId and
/// set kind=ADD_ON, all in the caller's audit tx. Already-linked
/// features return the existing add-on (idempotent, no duplicate).
/// Returns (feature, add_on, already_converted); None = unknown key.
pub async fn convert_to_addon(
    conn: &mut PgConnection,
    key: &str,
    dto: &ConvertDto,
) -> Result<Option<(Value, Value, bool)>, ApiError> {
    let Some(feature) = feature_by_key(conn, key).await? else {
        return Ok(None);
    };
    if let Some(existing_id) = feature["addOnId"].as_str().filter(|s| !s.is_empty())
        && let Some(addon) = addon_by_id(conn, existing_id).await?
    {
        return Ok(Some((feature, addon, true)));
    }
    let base_slug = dto.slug.clone().unwrap_or_else(|| slugify_key(key));
    let mut slug = base_slug.clone();
    for suffix in 2..=100 {
        let taken: Option<(String,)> =
            sqlx::query_as(r#"SELECT id::text FROM "AddOn" WHERE slug = $1 LIMIT 1"#)
                .bind(&slug)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db_err)?;
        if taken.is_none() {
            break;
        }
        slug = format!("{base_slug}-{suffix}");
    }
    let addon_id = new_id();
    let now = wall_now();
    let name = dto
        .name
        .clone()
        .unwrap_or_else(|| feature["name"].as_str().unwrap_or(key).to_string());
    let description = match &dto.description {
        Some(v) => v.clone(),
        None => feature["description"].as_str().map(str::to_string),
    };
    let sort_order = feature["sortOrder"].as_i64().unwrap_or(0) as i32;
    sqlx::query(
        r#"INSERT INTO "AddOn" (id, slug, name, description, price,
             currency, interval, "intervalDays", features, limits,
             "isActive", "isPublic", "sortOrder", metering,
             "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, $3, $4, $5::numeric, $6,
             $7::"BillingInterval", $8, $9, '{}'::jsonb,
             true, $10, $11, $12::jsonb, $13::timestamp, $13::timestamp)"#,
    )
    .bind(&addon_id)
    .bind(&slug)
    .bind(&name)
    .bind(description.as_deref())
    .bind(&dto.price_text)
    .bind(&dto.currency)
    .bind(dto.interval)
    .bind(dto.interval_days.map(|n| n as i32))
    .bind(vec![key.to_string()])
    .bind(dto.is_public)
    .bind(sort_order)
    .bind(dto.metering.as_ref().map(|v| v.to_string()))
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    sqlx::query(
        r#"UPDATE "Feature" SET kind = 'ADD_ON'::"FeatureKind",
             "addOnId" = $2, "updatedAt" = $3::timestamp
           WHERE key = $1"#,
    )
    .bind(key)
    .bind(&addon_id)
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let feature = feature_by_key(conn, key)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))?;
    let addon = addon_by_id(conn, &addon_id)
        .await?
        .ok_or_else(|| ApiError(HttpError::internal()))?;
    Ok(Some((feature, addon, false)))
}
