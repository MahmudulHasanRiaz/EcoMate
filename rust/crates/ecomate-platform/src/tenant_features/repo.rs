//! Per-tenant feature override SQL over `PlatformSetting`
//! (key `tenant_feature_overrides:<tenantId>`) plus the base
//! entitlement sources (plan version, active add-ons, applied
//! feature unlocks) the console state view attributes from.
//! Source attribution mirrors the registry union exactly
//! (internal/repo.rs): tenant planVersion features, active
//! subscription add-on features, FEATURE_UNLOCK effects.

use std::collections::HashMap;

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::{
    FeatureOverrides, PutBody, SETTING_KEY_PREFIX, apply_single, parse_stored, setting_key,
    with_prerequisites,
};
use crate::error::ApiError;
use crate::features::dto::kind_api;
use crate::internal::dto::{SYSTEM_FEATURES, effective_features};
use crate::plans::catalogue::FEATURE_KEYS;
use crate::rowjson::{db_err, fetch_json};
use ecomate_core::error::HttpError;

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// One tenant's stored overrides (empty when no row).
pub async fn load(conn: &mut PgConnection, tenant_id: &str) -> Result<FeatureOverrides, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT to_jsonb(value) FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(setting_key(tenant_id))
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|(value,)| parse_stored(&value)).unwrap_or_default())
}

/// Overrides for many tenants in one query (registry build):
/// tenant id -> overrides, only tenants with a stored row.
pub async fn load_many(
    conn: &mut PgConnection,
    tenant_ids: &[String],
) -> Result<HashMap<String, FeatureOverrides>, ApiError> {
    if tenant_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let keys: Vec<String> = tenant_ids.iter().map(|id| setting_key(id)).collect();
    let rows: Vec<(String, Value)> = sqlx::query_as(
        r#"SELECT key, to_jsonb(value) FROM "PlatformSetting" WHERE key = ANY($1::text[])"#,
    )
    .bind(&keys)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut out = HashMap::new();
    for (key, value) in rows {
        if let Some(tenant_id) = key.strip_prefix(SETTING_KEY_PREFIX) {
            out.insert(tenant_id.to_string(), parse_stored(&value));
        }
    }
    Ok(out)
}

/// Persist overrides; an empty set deletes the row so untouched
/// tenants stay row-less.
async fn store(
    conn: &mut PgConnection,
    tenant_id: &str,
    overrides: &FeatureOverrides,
) -> Result<(), ApiError> {
    if overrides.is_empty() {
        sqlx::query(r#"DELETE FROM "PlatformSetting" WHERE key = $1"#)
            .bind(setting_key(tenant_id))
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        return Ok(());
    }
    sqlx::query(
        r#"INSERT INTO "PlatformSetting" (key, value, "updatedAt")
           VALUES ($1, $2::jsonb, now())
           ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt""#,
    )
    .bind(setting_key(tenant_id))
    .bind(overrides.to_value())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Base entitlement sources for one tenant (pre-override).
struct Base {
    tenant: Value,
    plan: Vec<String>,
    addons: Vec<String>,
    unlocks: Vec<String>,
    payment_pending: bool,
    is_system: bool,
}

impl Base {
    /// Plan ∪ add-ons ∪ unlocks ∪ system set, order-deduped —
    /// the union overrides are applied to.
    fn union(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let system: &[&str] = if self.is_system {
            &SYSTEM_FEATURES
        } else {
            &[]
        };
        for feature in self
            .plan
            .iter()
            .chain(&self.addons)
            .chain(&self.unlocks)
            .map(String::as_str)
            .chain(system.iter().copied())
        {
            if !out.iter().any(|k| k == feature) {
                out.push(feature.to_string());
            }
        }
        out
    }
}

async fn load_base(conn: &mut PgConnection, tenant_id: &str) -> Result<Option<Base>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', t.id, 'slug', t.slug, 'name', t.name,
             'status', t.status, 'isSystem', t."isSystem",
             'planName', pl.name, 'planFeatures', pv.features,
             'subscriptionStatus', s.status) AS j
           FROM "Tenant" t
           LEFT JOIN "Subscription" s ON s."tenantId"::text = t.id::text
           LEFT JOIN "PlanVersion" pv ON pv.id::text = t."planVersionId"::text
           LEFT JOIN "Plan" pl ON pl.id::text = pv."planId"::text
           WHERE t.id::text = $1::text LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((tenant,)) = row else {
        return Ok(None);
    };
    let addon_rows: Vec<(Value, String)> = sqlx::query_as(
        r#"SELECT to_jsonb(a.features), a.slug::text
           FROM "SubscriptionAddOn" sa
           JOIN "Subscription" s ON s.id::text = sa."subscriptionId"::text
           JOIN "AddOn" a ON a.id::text = sa."addOnId"::text
           WHERE s."tenantId"::text = $1::text
             AND sa."startedAt" <= now()
             AND (sa."endedAt" IS NULL OR sa."endedAt" > now())
           ORDER BY sa.id ASC"#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let unlock_rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT to_jsonb(effect) FROM "TenantPurchase"
           WHERE "tenantId"::text = $1::text AND status = 'APPLIED'
             AND type = 'FEATURE_UNLOCK'
           ORDER BY "appliedAt" ASC NULLS LAST, id ASC"#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let payment_pending =
        tenant["status"] == "PAYMENT_PENDING" || tenant["subscriptionStatus"] == "PAYMENT_PENDING";
    Ok(Some(Base {
        plan: strings(&tenant["planFeatures"]),
        addons: addon_rows
            .iter()
            .flat_map(|(f, slug)| strings(f).into_iter().chain([slug.clone()]))
            .collect(),
        unlocks: unlock_rows
            .iter()
            .flat_map(|(effect,)| strings(&effect["features"]))
            .collect(),
        payment_pending,
        is_system: tenant["isSystem"].as_bool().unwrap_or(false),
        tenant,
    }))
}

fn tenant_not_found() -> ApiError {
    ApiError(HttpError::not_found("Tenant not found"))
}

/// Console state: every catalogue feature with its source,
/// override state and effective (post-override, post-prune)
/// on/off. `enabled` and `effective` carry the same value —
/// `enabled` is what the toggle renders, `effective` is the
/// entitlement truth the guard will enforce.
pub async fn state(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let base = load_base(conn, tenant_id)
        .await?
        .ok_or_else(tenant_not_found)?;
    let overrides = load(conn, tenant_id).await?;
    let catalogue = fetch_json(
        conn,
        r#"SELECT jsonb_build_object(
             'key', f.key, 'name', f.name, 'description', f.description,
             'category', f.category, 'kind', f.kind::text,
             'dependencies', to_jsonb(f.dependencies),
             'isActive', f."isActive", 'sortOrder', f."sortOrder") AS j
           FROM "Feature" f
           ORDER BY f.category ASC, f."sortOrder" ASC, f.key ASC"#,
        &[],
    )
    .await?;
    let effective = effective_features(
        &base.plan,
        &base.addons,
        &base.unlocks,
        base.payment_pending,
        base.is_system,
        &overrides,
    );
    let wildcard = effective.iter().any(|k| k == "*");
    let plan_wildcard = base.plan.iter().any(|k| k == "*");
    let by_key: HashMap<&str, &Value> = catalogue
        .iter()
        .filter_map(|row| row["key"].as_str().map(|key| (key, row)))
        .collect();
    // Catalogue-table order first, then any catalogue key the
    // table has no row for (still toggleable — the guard keys
    // off the catalogue, not the table).
    let mut ordered: Vec<&str> = catalogue
        .iter()
        .filter_map(|row| row["key"].as_str())
        .filter(|key| FEATURE_KEYS.contains(key))
        .collect();
    for key in FEATURE_KEYS {
        if !ordered.contains(key) {
            ordered.push(key);
        }
    }
    let features: Vec<Value> = ordered
        .iter()
        .map(|key| {
            let row = by_key.get(key);
            let override_state = overrides.state_of(key);
            let in_plan =
                plan_wildcard && *key != "store_migration" || base.plan.iter().any(|k| k == key);
            let in_addons = base.addons.iter().any(|k| k == key);
            let in_unlocks = base.unlocks.iter().any(|k| k == key);
            let in_system = base.is_system && SYSTEM_FEATURES.contains(key);
            let source = if override_state.is_some() {
                "override"
            } else if in_plan {
                "plan"
            } else if in_addons {
                "addon"
            } else if in_unlocks {
                "unlock"
            } else if in_system {
                "system"
            } else {
                "none"
            };
            let on = wildcard && *key != "store_migration" || effective.iter().any(|k| k == key);
            json!({
                "key": key,
                "label": row.and_then(|r| r["name"].as_str()).unwrap_or(key),
                "description": row.map(|r| r["description"].clone()).unwrap_or(Value::Null),
                "category": row.and_then(|r| r["category"].as_str()).unwrap_or("Other"),
                "kind": row
                    .and_then(|r| r["kind"].as_str())
                    .map(kind_api)
                    .unwrap_or("initial"),
                "dependencies": row
                    .map(|r| r["dependencies"].clone())
                    .unwrap_or_else(|| json!([])),
                "source": source,
                "override": override_state.map(|on| if on { "enabled" } else { "disabled" }),
                "baseEnabled": in_plan || in_addons || in_unlocks || in_system,
                "enabled": on,
                "effective": on,
            })
        })
        .collect();
    Ok(json!({
        "tenantId": base.tenant["id"],
        "slug": base.tenant["slug"],
        "planName": base.tenant["planName"],
        "paymentPending": base.payment_pending,
        "overrides": overrides.to_value(),
        "features": features,
    }))
}

/// Apply a validated PUT and return the fresh state (same tx).
pub async fn put(
    conn: &mut PgConnection,
    tenant_id: &str,
    body: &PutBody,
) -> Result<Value, ApiError> {
    let base = load_base(conn, tenant_id)
        .await?
        .ok_or_else(tenant_not_found)?;
    let union = base.union();
    let mut overrides = match body {
        PutBody::Single { key, enabled } => {
            let mut current = load(conn, tenant_id).await?;
            apply_single(&mut current, &union, key, *enabled);
            current
        }
        PutBody::Replace(replacement) => replacement.clone(),
    };
    with_prerequisites(&mut overrides, &union);
    store(conn, tenant_id, &overrides).await?;
    state(conn, tenant_id).await
}
