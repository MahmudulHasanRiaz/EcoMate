//! Landing-content SQL legs (wave 9 lane C). Node evidence:
//! main 69d487c landing-content.drizzle.ts + constants (sections,
//! public grouped shapes, draft live-value from latest revision).
//! Service file was rate-limited (429) — grouped/health/publish
//! shapes follow constants + controller comments, provisional.

use std::collections::HashMap;

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::repo::{Binds, fetch_one_conflict, page_envelope, some};
use crate::error::ApiError;
use crate::rowjson::{
    Col, Kind, fetch_count, fetch_json, fetch_json_one, new_id, obj_json, wall_now,
};

use Kind::{D, V};

pub(crate) const LANDING: &[Col] = &[
    ("id", V),
    ("section", V),
    ("key", V),
    ("locale", V),
    ("value", V),
    ("sortOrder", V),
    ("isActive", V),
    ("status", V),
    ("version", V),
    ("createdAt", D),
    ("updatedAt", D),
];

pub(crate) const REVISION: &[Col] = &[
    ("id", V),
    ("landingContentId", V),
    ("version", V),
    ("value", V),
    ("actorId", V),
    ("note", V),
    ("createdAt", D),
];

pub(crate) const SECTIONS: [&str; 24] = [
    "hero",
    "capabilities",
    "faq",
    "testimonials",
    "partners",
    "contact",
    "seo",
    "leadForm",
    "proof",
    "faqMeta",
    "pricingCopy",
    "gettingStarted",
    "walkthrough",
    "videoSection",
    "heroTabs",
    "dock",
    "header",
    "nav",
    "footer",
    "footerLinks",
    "visibility",
    "legal.privacy",
    "legal.terms",
    "publicSite",
];

const LIST_SECTIONS: [&str; 7] = [
    "faq",
    "testimonials",
    "partners",
    "nav",
    "footerLinks",
    "legal.privacy",
    "legal.terms",
];
const MAP_SECTIONS: [&str; 2] = ["capabilities", "visibility"];
const SCALAR_SECTIONS: [&str; 3] = ["hero", "contact", "seo"];

pub async fn list_landing(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    section: Option<&str>,
    locale: Option<&str>,
) -> Result<Value, ApiError> {
    let mut binds: Binds = Vec::new();
    let mut conds: Vec<String> = Vec::new();
    if let Some(s) = section.filter(|s| SECTIONS.contains(s)) {
        binds.push(some(s));
        conds.push(format!("section = ${}", binds.len()));
    }
    if let Some(l) = locale.filter(|l| ["en", "bn"].contains(l)) {
        binds.push(some(l));
        conds.push(format!("locale = ${}", binds.len()));
    }
    let where_sql = if conds.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conds.join(" AND "))
    };
    let total = fetch_count(
        conn,
        &format!("SELECT count(*)::text FROM \"LandingContent\" {where_sql}"),
        &binds,
    )
    .await?;
    binds.push(some(&limit.to_string()));
    binds.push(some(&((page - 1) * limit).to_string()));
    let sql = format!(
        "SELECT {} FROM \"LandingContent\" {where_sql} \
         ORDER BY section ASC, locale ASC, \"sortOrder\" ASC, key ASC, id ASC \
         LIMIT ${}::int OFFSET ${}::int",
        obj_json("", LANDING),
        binds.len() - 1,
        binds.len()
    );
    let rows = fetch_json(conn, &sql, &binds).await?;
    Ok(page_envelope(rows, page, limit, total))
}

pub async fn landing_by_id(conn: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"LandingContent\" WHERE id = $1 LIMIT 1",
        obj_json("", LANDING)
    );
    fetch_json_one(conn, &sql, &[some(id)]).await
}

/// Latest revision value per draft row id (Node liveValuesForDrafts).
async fn live_values(
    conn: &mut PgConnection,
    rows: &[Value],
) -> Result<HashMap<String, Value>, ApiError> {
    let draft_ids: Vec<String> = rows
        .iter()
        .filter(|r| r["status"].as_str() != Some("published"))
        .filter_map(|r| r["id"].as_str().map(str::to_string))
        .collect();
    let mut map = HashMap::new();
    if draft_ids.is_empty() {
        return Ok(map);
    }
    let placeholders = draft_ids
        .iter()
        .enumerate()
        .map(|(i, _)| format!("${}", i + 1))
        .collect::<Vec<_>>()
        .join(", ");
    let binds: Binds = draft_ids.iter().map(|id| some(id)).collect();
    let sql = format!(
        "SELECT jsonb_build_object('landingContentId', \"landingContentId\", 'value', value) \
         FROM (SELECT DISTINCT ON (\"landingContentId\") \"landingContentId\", value \
         FROM \"LandingContentRevision\" WHERE \"landingContentId\" IN ({placeholders}) \
         ORDER BY \"landingContentId\" ASC, version DESC, \"createdAt\" DESC, id DESC) latest"
    );
    for row in fetch_json(conn, &sql, &binds).await? {
        if let Some(id) = row["landingContentId"].as_str() {
            map.insert(id.to_string(), row["value"].clone());
        }
    }
    Ok(map)
}

fn live_value(row: &Value, live: &HashMap<String, Value>) -> Value {
    if row["status"].as_str() == Some("published") {
        return row["value"].clone();
    }
    row["id"]
        .as_str()
        .and_then(|id| live.get(id).cloned())
        .unwrap_or(Value::Null)
}

/// Public grouped landing content: {locale: {section: shape}}.
/// Draft rows serve their latest revision (live) value; rows with
/// no live value are skipped.
pub async fn public_grouped(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"LandingContent\" WHERE \"isActive\" = true \
         ORDER BY locale ASC, section ASC, \"sortOrder\" ASC, key ASC, id ASC",
        obj_json("", LANDING)
    );
    let rows = fetch_json(conn, &sql, &[]).await?;
    let live = live_values(conn, &rows).await?;
    let mut out = json!({});
    for row in &rows {
        let value = live_value(row, &live);
        if value.is_null() && row["status"].as_str() != Some("published") {
            continue;
        }
        let locale = row["locale"].as_str().unwrap_or("en");
        let section = row["section"].as_str().unwrap_or_default();
        let key = row["key"].as_str().unwrap_or_default();
        let slot = &mut out[locale][section];
        if LIST_SECTIONS.contains(&section) {
            let mut item = json!({"key": key});
            if let Value::Object(fields) = &value {
                for (k, v) in fields {
                    item[k] = v.clone();
                }
            } else {
                item["value"] = value;
            }
            if !slot.is_array() {
                *slot = json!([]);
            }
            if let Value::Array(items) = slot {
                items.push(item);
            }
        } else if MAP_SECTIONS.contains(&section) || SCALAR_SECTIONS.contains(&section) {
            if !slot.is_object() {
                *slot = json!({});
            }
            slot[key] = value;
        } else {
            // Object sections: single 'main' row value is the object.
            *slot = value;
        }
    }
    Ok(out)
}

/// Public legal doc blocks for one locale (section legal.{doc}).
pub async fn public_legal(
    conn: &mut PgConnection,
    section: &str,
    locale: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"LandingContent\" \
         WHERE section = $1 AND locale = $2 AND \"isActive\" = true \
         ORDER BY \"sortOrder\" ASC, key ASC, id ASC",
        obj_json("", LANDING)
    );
    let rows = fetch_json(conn, &sql, &[some(section), some(locale)]).await?;
    let live = live_values(conn, &rows).await?;
    let blocks: Vec<Value> = rows
        .iter()
        .filter_map(|row| {
            let value = live_value(row, &live);
            if value.is_null() && row["status"].as_str() != Some("published") {
                None
            } else {
                Some(value)
            }
        })
        .collect();
    Ok(json!(blocks))
}

/// Content health: per-section counts + locales present
/// (shape provisional — service file rate-limited).
pub async fn health(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let rows = fetch_json(
        conn,
        "SELECT jsonb_build_object('section', section, 'key', key, 'locale', locale, \
         'isActive', \"isActive\", 'status', status) FROM \"LandingContent\" \
         ORDER BY section ASC, key ASC, locale ASC, id ASC",
        &[],
    )
    .await?;
    let mut sections = json!({});
    for row in &rows {
        let section = row["section"].as_str().unwrap_or_default();
        let entry = &mut sections[section];
        if !entry.is_object() {
            *entry = json!({"total": 0, "active": 0, "published": 0, "locales": {}});
        }
        entry["total"] = json!(entry["total"].as_i64().unwrap_or(0) + 1);
        if row["isActive"].as_bool() == Some(true) {
            entry["active"] = json!(entry["active"].as_i64().unwrap_or(0) + 1);
        }
        if row["status"].as_str() == Some("published") {
            entry["published"] = json!(entry["published"].as_i64().unwrap_or(0) + 1);
        }
        let locale = row["locale"].as_str().unwrap_or_default();
        entry["locales"][locale] = json!(entry["locales"][locale].as_i64().unwrap_or(0) + 1);
    }
    Ok(json!({"sections": sections, "total": rows.len()}))
}

pub async fn revisions(conn: &mut PgConnection, id: &str) -> Result<Option<Vec<Value>>, ApiError> {
    if landing_by_id(conn, id).await?.is_none() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {} FROM \"LandingContentRevision\" WHERE \"landingContentId\" = $1 \
         ORDER BY \"createdAt\" DESC, version DESC, id DESC",
        obj_json("", REVISION)
    );
    Ok(Some(fetch_json(conn, &sql, &[some(id)]).await?))
}

pub async fn insert_revision(
    conn: &mut PgConnection,
    landing_id: &str,
    version: i64,
    value: &Value,
    actor_id: &str,
    note: Option<&str>,
) -> Result<Value, ApiError> {
    let sql = format!(
        "INSERT INTO \"LandingContentRevision\" \
         (id, \"landingContentId\", version, value, \"actorId\", note, \"createdAt\") \
         VALUES ($1, $2, $3::int, $4::jsonb, $5, $6, $7::timestamp) RETURNING {}",
        obj_json("", REVISION)
    );
    let binds: Binds = vec![
        some(&new_id()),
        some(landing_id),
        some(&version.to_string()),
        some(&value.to_string()),
        some(actor_id),
        note.map(str::to_string),
        some(&wall_now()),
    ];
    match fetch_one_conflict(conn, &sql, &binds, "Revision already exists").await? {
        Some(row) => Ok(row),
        None => Err(ApiError(ecomate_core::error::HttpError::internal())),
    }
}

pub async fn revision_by_id(
    conn: &mut PgConnection,
    landing_id: &str,
    revision_id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} FROM \"LandingContentRevision\" \
         WHERE id = $1 AND \"landingContentId\" = $2 LIMIT 1",
        obj_json("", REVISION)
    );
    fetch_json_one(conn, &sql, &[some(revision_id), some(landing_id)]).await
}
