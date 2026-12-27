//! Features SQL over "Feature" (+ linked "AddOn", plan versions
//! on detail, convert legs). Shapes mirror Node
//! FeaturesService.present/detail/bulkKind and
//! AddOnsService.convertFromFeature exactly: list carries the
//! linked `addOn` object, detail adds `plans[]`, bulk-kind
//! returns the {kind, requested, updated, keys} envelope data,
//! convert honours dryRun (default true) and 409s when already
//! converted.

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::{ConvertDto, FeaturePatch, convert_slug};
use crate::error::ApiError;
use crate::plans::catalogue::{FEATURE_KEYS, dependencies_of};
use crate::rowjson::{db_err, fetch_json, fetch_json_one, new_id, wall_now};
use ecomate_core::error::HttpError;

const FEATURE_JSON: &str = r#"jsonb_build_object(
    'key', f.key, 'name', f.name, 'description', f.description,
    'category', f.category, 'dependencies', to_jsonb(f.dependencies),
    'unit', f.unit, 'isActive', f."isActive", 'sortOrder', f."sortOrder",
    'kind', f.kind::text, 'scope', f.scope,
    'withoutAccess', f."withoutAccess", 'addOnId', f."addOnId",
    'addOn', CASE WHEN a.id IS NULL THEN NULL ELSE jsonb_build_object(
        'id', a.id, 'slug', a.slug, 'name', a.name,
        'price', a.price::float8, 'currency', a.currency,
        'isActive', a."isActive") END)"#;

const FEATURE_FROM: &str = r#""Feature" f LEFT JOIN "AddOn" a ON a.id::text = f."addOnId"::text"#;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Node list: active features only, optional kind/category
/// exact filters, search = case-insensitive contains over
/// key/name/description (LIKE wildcards escaped).
pub async fn list_features(
    conn: &mut PgConnection,
    kind_db: Option<&str>,
    category: Option<&str>,
    search: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let pattern = search.map(str::trim).filter(|s| !s.is_empty()).map(|term| {
        let escaped = term
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        format!("%{escaped}%")
    });
    let sql = format!(
        r#"SELECT {FEATURE_JSON} AS j FROM {FEATURE_FROM}
           WHERE f."isActive" = true
             AND ($1::text IS NULL OR f.kind = $1::"FeatureKind")
             AND ($2::text IS NULL OR f.category = $2)
             AND ($3::text IS NULL OR f.key ILIKE $3 ESCAPE '\'
                  OR f.name ILIKE $3 ESCAPE '\'
                  OR f.description ILIKE $3 ESCAPE '\')
           ORDER BY f.category ASC, f."sortOrder" ASC, f.key ASC"#
    );
    fetch_json(
        conn,
        &sql,
        &[
            kind_db.map(str::to_string),
            category.map(str::to_string),
            pattern,
        ],
    )
    .await
}

pub async fn feature_by_key(conn: &mut PgConnection, key: &str) -> Result<Option<Value>, ApiError> {
    let sql = format!(r#"SELECT {FEATURE_JSON} AS j FROM {FEATURE_FROM} WHERE f.key = $1 LIMIT 1"#);
    fetch_json_one(conn, &sql, &[some(key)]).await
}

/// Node detail `plans[]`: every plan version whose features
/// include the key or the `*` wildcard, with isLatest folded
/// from each plan's max version.
pub async fn feature_plans(conn: &mut PgConnection, key: &str) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'planId', v."planId", 'planName', p.name, 'planSlug', p.slug,
             'planActive', p."isActive", 'planArchived', NOT p."isActive",
             'versionArchived', v."archivedAt" IS NOT NULL,
             'archived', (NOT p."isActive") OR v."archivedAt" IS NOT NULL,
             'versionId', v.id,
             'version', v.version, 'price', v.price::float8,
             'currency', v.currency,
             'isLatest', v.version = (SELECT max(v2.version)
                 FROM "PlanVersion" v2 WHERE v2."planId"::text = v."planId"::text)) AS j
           FROM "PlanVersion" v
           JOIN "Plan" p ON p.id::text = v."planId"::text
           WHERE v.features @> ARRAY[$1]::text[]
              OR v.features @> ARRAY['*']::text[]
           ORDER BY v."planId" ASC, v.version DESC, v.id DESC"#,
    )
    .bind(key)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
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

/// Bulk kind classification (Node bulkKind): unknown keys are a
/// 400 naming them; only rows whose kind actually changes are
/// updated/counted. Returns (requested, changed keys in input
/// order) for the {kind, requested, updated, keys} envelope.
pub async fn bulk_kind(
    conn: &mut PgConnection,
    items: &[(String, &'static str)],
) -> Result<(usize, Vec<String>), ApiError> {
    let keys: Vec<String> = items.iter().map(|(key, _)| key.clone()).collect();
    let rows: Vec<(String, String)> =
        sqlx::query_as(r#"SELECT key, kind::text FROM "Feature" WHERE key = ANY($1::text[])"#)
            .bind(&keys)
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
    let found: std::collections::HashMap<&str, &str> = rows
        .iter()
        .map(|(k, kind)| (k.as_str(), kind.as_str()))
        .collect();
    let missing: Vec<&str> = keys
        .iter()
        .map(String::as_str)
        .filter(|key| !found.contains_key(key))
        .collect();
    if !missing.is_empty() {
        return Err(ApiError(HttpError::bad_request(format!(
            "Unknown feature key(s): {}",
            missing.join(", ")
        ))));
    }
    let mut changed: Vec<String> = Vec::new();
    for (key, kind) in items {
        if found.get(key.as_str()) == Some(kind) {
            continue;
        }
        sqlx::query(
            r#"UPDATE "Feature" SET kind = $2::"FeatureKind",
                 "updatedAt" = $3::timestamp
               WHERE key = $1"#,
        )
        .bind(key)
        .bind(kind)
        .bind(wall_now())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        changed.push(key.clone());
    }
    Ok((keys.len(), changed))
}

/// One affected plan in the convert scan: latest version row
/// (full fields needed to re-version without the key).
struct AffectedPlan {
    plan_id: String,
    plan_name: String,
    latest: Option<Value>,
}

struct ConvertScan {
    feature_name: String,
    affected_plans: Vec<AffectedPlan>,
    tenants: Vec<Value>,
}

/// Node convertFeatureScanRow: active plans whose LATEST
/// version includes the key + TRIAL/ACTIVE/PAST_DUE
/// subscriptions on those plans.
async fn convert_scan(
    conn: &mut PgConnection,
    key: &str,
    feature_name: String,
) -> Result<ConvertScan, ApiError> {
    let plan_rows = fetch_json(
        conn,
        r#"SELECT jsonb_build_object(
             'planId', p.id, 'planName', p.name,
             'latest', CASE WHEN pv.id IS NULL THEN NULL ELSE jsonb_build_object(
                 'id', pv.id, 'version', pv.version,
                 'price', pv.price::text, 'currency', pv.currency,
                 'interval', pv.interval::text,
                 'intervalDays', pv."intervalDays",
                 'trialDays', pv."trialDays",
                 'features', to_jsonb(pv.features),
                 'limits', pv.limits, 'pricing', pv.pricing,
                 'graceDays', pv."graceDays") END) AS j
           FROM "Plan" p
           LEFT JOIN LATERAL (SELECT * FROM "PlanVersion" v
             WHERE v."planId"::text = p.id::text
             ORDER BY v.version DESC, v.id DESC LIMIT 1) pv ON true
           WHERE p."isActive" = true
           ORDER BY p.id ASC"#,
        &[],
    )
    .await?;
    let affected_plans: Vec<AffectedPlan> = plan_rows
        .into_iter()
        .filter(|row| {
            row["latest"]["features"]
                .as_array()
                .is_some_and(|features| features.iter().any(|f| f.as_str() == Some(key)))
        })
        .map(|row| AffectedPlan {
            plan_id: row["planId"].as_str().unwrap_or_default().to_string(),
            plan_name: row["planName"].as_str().unwrap_or_default().to_string(),
            latest: if row["latest"].is_null() {
                None
            } else {
                Some(row["latest"].clone())
            },
        })
        .collect();
    let plan_ids: Vec<String> = affected_plans.iter().map(|p| p.plan_id.clone()).collect();
    let tenants = if plan_ids.is_empty() {
        Vec::new()
    } else {
        let rows: Vec<(Value,)> = sqlx::query_as(
            r#"SELECT jsonb_build_object(
                 'tenantId', s."tenantId", 'tenantName', t.name,
                 'tenantSlug', t.slug, 'planId', pv."planId",
                 'subscriptionId', s.id) AS j
               FROM "Subscription" s
               JOIN "Tenant" t ON t.id::text = s."tenantId"::text
               JOIN "PlanVersion" pv ON pv.id::text = s."planVersionId"::text
               WHERE pv."planId"::text = ANY($1::text[])
                 AND s.status IN ('TRIAL', 'ACTIVE', 'PAST_DUE')
               ORDER BY s.id ASC"#,
        )
        .bind(&plan_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        rows.into_iter().map(|r| r.0).collect()
    };
    Ok(ConvertScan {
        feature_name,
        affected_plans,
        tenants,
    })
}

fn strings_of(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Pre-validate a re-versioned feature list before any write
/// (Node asserts known keys pre-attach, closure in addVersion —
/// here both run first so a doomed conversion writes nothing).
fn assert_reversionable(features: &[String]) -> Result<(), ApiError> {
    let unknown: Vec<&str> = features
        .iter()
        .map(String::as_str)
        .filter(|key| *key != "*" && !FEATURE_KEYS.contains(key))
        .collect();
    if !unknown.is_empty() {
        return Err(ApiError(HttpError::bad_request(format!(
            "Unknown feature key(s): {}",
            unknown.join(", ")
        ))));
    }
    if !features.iter().any(|key| key == "*") {
        for key in features {
            for dep in dependencies_of(key) {
                if !features.iter().any(|held| held == dep) {
                    return Err(ApiError(HttpError::bad_request(format!(
                        "This plan version is missing prerequisite feature {dep} required by {key}"
                    ))));
                }
            }
        }
    }
    Ok(())
}

/// Convert a feature to a paid add-on (Node convertToAddOn +
/// convertFromFeature). Dry-run (the default) only scans;
/// execute creates the add-on, grandfather-attaches affected
/// subscriptions, re-versions affected plans without the key
/// and applies the new versions, then flips the Feature row —
/// all in the caller's audit tx (Node ran three txs; atomicity
/// gain, same end state). Already converted = 409, slug taken
/// = 409, unknown feature = 404.
pub async fn convert_to_addon(
    conn: &mut PgConnection,
    key: &str,
    dto: &ConvertDto,
) -> Result<Value, ApiError> {
    let feature: Option<(String, Option<String>)> =
        sqlx::query_as(r#"SELECT name, "addOnId" FROM "Feature" WHERE key = $1 LIMIT 1"#)
            .bind(key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    let Some((feature_name, add_on_id)) = feature else {
        return Err(ApiError(HttpError::not_found(format!(
            "Feature \"{key}\" not found"
        ))));
    };
    if add_on_id.is_some_and(|id| !id.is_empty()) {
        return Err(ApiError(HttpError::conflict(format!(
            "Feature \"{key}\" is already sold as an add-on"
        ))));
    }
    let slug = convert_slug(key);
    let scan = convert_scan(conn, key, feature_name).await?;
    if dto.dry_run {
        return Ok(json!({
            "dryRun": true,
            "featureKey": key,
            "slug": slug,
            "price": dto.price,
            "affectedPlans": scan.affected_plans.iter().map(|plan| json!({
                "planId": plan.plan_id,
                "planName": plan.plan_name,
                "latestVersionId": plan.latest.as_ref().map(|v| v["id"].clone()),
            })).collect::<Vec<_>>(),
            "affectedTenants": scan.tenants.len(),
            "tenants": scan.tenants,
        }));
    }
    // Validate every re-versioned list before creating anything.
    for plan in &scan.affected_plans {
        if let Some(latest) = &plan.latest {
            let features: Vec<String> = strings_of(&latest["features"])
                .into_iter()
                .filter(|held| held != key)
                .collect();
            assert_reversionable(&features)?;
        }
    }
    let existing: Option<(String,)> =
        sqlx::query_as(r#"SELECT id::text FROM "AddOn" WHERE slug = $1 LIMIT 1"#)
            .bind(&slug)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if existing.is_some() {
        return Err(ApiError(HttpError::conflict(format!(
            "An add-on with slug \"{slug}\" already exists"
        ))));
    }
    let addon_id = new_id();
    let now = wall_now();
    let name = dto
        .name
        .clone()
        .unwrap_or_else(|| scan.feature_name.clone());
    let description = match &dto.description {
        Some(value) => value.clone(),
        None => Some(format!(
            "Converted from the {} plan feature",
            scan.feature_name
        )),
    };
    let interval_days = if dto.interval == "CUSTOM" {
        Some(dto.interval_days.unwrap_or(30))
    } else {
        None
    };
    sqlx::query(
        r#"INSERT INTO "AddOn" (id, slug, name, description, price,
             currency, interval, "intervalDays", features, limits,
             "isActive", "isPublic", "sortOrder", metering,
             "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, $3, $4, $5::numeric, 'BDT',
             $6::"BillingInterval", $7, $8, '{}'::jsonb,
             true, true, 0, NULL, $9::timestamp, $9::timestamp)"#,
    )
    .bind(&addon_id)
    .bind(&slug)
    .bind(&name)
    .bind(description.as_deref())
    .bind(&dto.price_text)
    .bind(dto.interval)
    .bind(interval_days.map(|n| n as i32))
    .bind(vec![key.to_string()])
    .bind(&now)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    // Grandfather-attach (upsert resets startedAt/endedAt only).
    let mut attached = 0usize;
    for tenant in &scan.tenants {
        let Some(subscription_id) = tenant["subscriptionId"].as_str() else {
            continue;
        };
        sqlx::query(
            r#"INSERT INTO "SubscriptionAddOn" (id, "subscriptionId",
                 "addOnId", "startedAt", "endedAt", "trialGranted",
                 quantity, "confirmedAt")
               VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamp,
                 NULL, false, 1, NULL)
               ON CONFLICT ("subscriptionId", "addOnId") DO UPDATE SET
                 "startedAt" = EXCLUDED."startedAt", "endedAt" = NULL"#,
        )
        .bind(new_id())
        .bind(subscription_id)
        .bind(&addon_id)
        .bind(&now)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        attached += 1;
    }
    // Re-version affected plans without the key + apply to their
    // TRIAL/ACTIVE/PAST_DUE subscriptions (attach-first ordering
    // above means the feature never drops from any tenant).
    let mut versions_created: Vec<Value> = Vec::new();
    for plan in &scan.affected_plans {
        let Some(latest) = &plan.latest else {
            continue;
        };
        let features: Vec<String> = strings_of(&latest["features"])
            .into_iter()
            .filter(|held| held != key)
            .collect();
        let version = latest["version"].as_i64().unwrap_or(0) + 1;
        let version_id = new_id();
        let interval = match latest["interval"].as_str() {
            Some("ONE_TIME") | None => "MONTHLY",
            Some(other) => other,
        };
        sqlx::query(
            r#"INSERT INTO "PlanVersion"
                 (id, "planId", version, price, currency, interval,
                  "intervalDays", "trialDays", features, limits, pricing,
                  "graceDays", "effectiveFrom", "isDefault",
                  "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4::numeric, $5, $6::"BillingInterval",
                 $7, $8, $9::text[], $10::jsonb, $11::jsonb, $12,
                 $13::timestamp, false, $13::timestamp, $13::timestamp)"#,
        )
        .bind(&version_id)
        .bind(&plan.plan_id)
        .bind(version)
        .bind(latest["price"].as_str().unwrap_or("0"))
        .bind(latest["currency"].as_str().unwrap_or("BDT"))
        .bind(interval)
        .bind(latest["intervalDays"].as_i64().map(|n| n as i32))
        .bind(latest["trialDays"].as_i64().unwrap_or(14) as i32)
        .bind(&features)
        .bind(latest["limits"].to_string())
        .bind(latest["pricing"].to_string())
        .bind(latest["graceDays"].as_i64().unwrap_or(7) as i32)
        .bind(&now)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        let snapshot = json!({
            "features": features,
            "limits": latest["limits"],
            "changedAt": format!("{now}Z"),
        });
        sqlx::query(
            r#"UPDATE "Subscription" s SET "planVersionId" = $2,
                 "entitlementsSnapshot" = $3::jsonb, "updatedAt" = $4::timestamp
               FROM "PlanVersion" pv
               WHERE pv.id::text = s."planVersionId"::text
                 AND pv."planId"::text = $1::text
                 AND s."planVersionId"::text <> $2::text
                 AND s.status IN ('TRIAL', 'ACTIVE', 'PAST_DUE')"#,
        )
        .bind(&plan.plan_id)
        .bind(&version_id)
        .bind(snapshot.to_string())
        .bind(&now)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        sqlx::query(
            r#"UPDATE "Tenant" t SET "planVersionId" = $1,
                 "updatedAt" = $2::timestamp
               FROM "Subscription" s
               WHERE s."tenantId"::text = t.id::text
                 AND s."planVersionId"::text = $1::text"#,
        )
        .bind(&version_id)
        .bind(&now)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        versions_created.push(json!({
            "planId": plan.plan_id,
            "versionId": version_id,
            "version": version,
        }));
    }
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
    Ok(json!({
        "dryRun": false,
        "featureKey": key,
        "addOnId": addon_id,
        "slug": slug,
        "price": dto.price,
        "attached": attached,
        "plans": versions_created,
        "tenants": scan.tenants,
    }))
}
