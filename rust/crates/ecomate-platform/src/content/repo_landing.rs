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

/// Content health (lib/lane-a-landing.ts contract):
/// {sections: [{section,total,published,draft,missingEn,
/// missingBn}], totals: {...same sums}}. published = status
/// 'published' AND isActive; draft = status 'draft';
/// missingEn/missingBn = distinct keys in the section with no
/// row in that locale. Sections present in data only, sorted.
pub async fn health(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let rows = fetch_json(
        conn,
        "SELECT jsonb_build_object('section', section, 'key', key, 'locale', locale, \
         'isActive', \"isActive\", 'status', status::text) FROM \"LandingContent\" \
         ORDER BY section ASC, key ASC, locale ASC, id ASC",
        &[],
    )
    .await?;
    Ok(shape_health(&rows))
}

/// Pure health shaper (see health()).
pub fn shape_health(rows: &[Value]) -> Value {
    use std::collections::{BTreeMap, BTreeSet};
    #[derive(Default)]
    struct Acc {
        total: i64,
        published: i64,
        draft: i64,
        en_keys: BTreeSet<String>,
        bn_keys: BTreeSet<String>,
        all_keys: BTreeSet<String>,
    }
    let mut by_section: BTreeMap<String, Acc> = BTreeMap::new();
    for row in rows {
        let section = row["section"].as_str().unwrap_or_default().to_string();
        let key = row["key"].as_str().unwrap_or_default().to_string();
        let acc = by_section.entry(section).or_default();
        acc.total += 1;
        match row["status"].as_str() {
            Some("published") if row["isActive"].as_bool() == Some(true) => {
                acc.published += 1;
            }
            Some("draft") => acc.draft += 1,
            _ => {}
        }
        match row["locale"].as_str() {
            Some("en") => {
                acc.en_keys.insert(key.clone());
            }
            Some("bn") => {
                acc.bn_keys.insert(key.clone());
            }
            _ => {}
        }
        acc.all_keys.insert(key);
    }
    let mut totals = json!({
        "total": 0, "published": 0, "draft": 0, "missingEn": 0, "missingBn": 0,
    });
    let sections: Vec<Value> = by_section
        .into_iter()
        .map(|(section, acc)| {
            let missing_en = acc.all_keys.difference(&acc.en_keys).count() as i64;
            let missing_bn = acc.all_keys.difference(&acc.bn_keys).count() as i64;
            for (k, v) in [
                ("total", acc.total),
                ("published", acc.published),
                ("draft", acc.draft),
                ("missingEn", missing_en),
                ("missingBn", missing_bn),
            ] {
                totals[k] = json!(totals[k].as_i64().unwrap_or(0) + v);
            }
            json!({
                "section": section,
                "total": acc.total,
                "published": acc.published,
                "draft": acc.draft,
                "missingEn": missing_en,
                "missingBn": missing_bn,
            })
        })
        .collect();
    let row_count = totals["total"].clone();
    if let Some(obj) = totals.as_object_mut() {
        obj.insert("rows".into(), row_count.clone());
        obj.insert("rowCount".into(), row_count.clone());
        obj.insert("sectionCount".into(), json!(sections.len()));
    }
    json!({
        "sections": sections, "totals": totals,
        "rows": row_count, "rowCount": row_count,
        "totalRows": row_count,
    })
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod health_tests {
    use super::*;

    #[test]
    fn health_shape() {
        let rows = vec![
            json!({"section": "hero", "key": "title", "locale": "en",
                   "isActive": true, "status": "published"}),
            json!({"section": "hero", "key": "title", "locale": "bn",
                   "isActive": false, "status": "published"}),
            json!({"section": "hero", "key": "sub", "locale": "en",
                   "isActive": true, "status": "draft"}),
        ];
        let out = shape_health(&rows);
        assert_eq!(out["sections"][0]["section"], json!("hero"));
        assert_eq!(out["sections"][0]["total"], json!(3));
        // published requires isActive: bn title excluded.
        assert_eq!(out["sections"][0]["published"], json!(1));
        assert_eq!(out["sections"][0]["draft"], json!(1));
        assert_eq!(out["sections"][0]["missingEn"], json!(0));
        assert_eq!(out["sections"][0]["missingBn"], json!(1));
        assert_eq!(out["totals"]["total"], json!(3));
        assert_eq!(shape_health(&[])["sections"], json!([]));
    }
}
