//! Internal SQL: registry build (exact Node listRegistryTenants
//! batches) + resolve-host lookups. verificationToken never selected.

use std::collections::HashMap;

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::{effective_features, registry_record};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "internal query failed");
    ApiError(HttpError::internal())
}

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

/// Registry tenants array (Node registry() tenants field).
/// blockedAreas/quota/pricing computation: pricing/billing lanes.
pub async fn registry_tenants(
    conn: &mut PgConnection,
    now_wall: &str,
) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', t.id, 'slug', t.slug, 'isSystem', t."isSystem",
             'name', t.name, 'status', t.status,
             'trialEndsAt', to_char(t."trialEndsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'graceEndsAt', to_char(t."graceEndsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'planName', pl.name, 'planFeatures', pv.features,
             'planLimits', pv.limits,
             'subscription', CASE WHEN s.id IS NULL THEN NULL ELSE
               jsonb_build_object('status', s.status,
                 'trialEndsAt', to_char(s."trialEndsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                 'currentPeriodStart', to_char(s."currentPeriodStart" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                 'currentPeriodEnd', to_char(s."currentPeriodEnd" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
               END) AS j
           FROM "Tenant" t
           LEFT JOIN "Subscription" s ON s."tenantId" = t.id
           LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId"
           LEFT JOIN "Plan" pl ON pl.id = pv."planId"
           LEFT JOIN "TenantBlockingOverride" bo ON bo."tenantId" = t.id
           WHERE t.status <> 'DELETED'
           ORDER BY t."createdAt" ASC, t.id ASC"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let bases: Vec<Value> = rows.into_iter().map(|r| r.0).collect();
    if bases.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<Uuid> = bases
        .iter()
        .filter_map(|b| b["id"].as_str().and_then(|s| s.parse().ok()))
        .collect();

    let domains: Vec<(Uuid, String, String, bool, String)> = sqlx::query_as(
        r#"SELECT "tenantId", host, status, "isPrimary", role
           FROM "TenantDomain" WHERE "tenantId" = ANY($1) ORDER BY id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let addons: Vec<(Uuid, Value)> = sqlx::query_as(
        r#"SELECT s."tenantId", a.features
           FROM "SubscriptionAddOn" sa
           JOIN "Subscription" s ON s.id = sa."subscriptionId"
           JOIN "AddOn" a ON a.id = sa."addOnId"
           WHERE s."tenantId" = ANY($1)
             AND sa."startedAt" <= $2::timestamp
             AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp)
           ORDER BY sa.id ASC"#,
    )
    .bind(&ids)
    .bind(now_wall)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let purchases: Vec<(Uuid, Value)> = sqlx::query_as(
        r#"SELECT "tenantId", effect FROM "TenantPurchase"
           WHERE "tenantId" = ANY($1) AND status = 'APPLIED'
             AND type = 'FEATURE_UNLOCK'
           ORDER BY "appliedAt" ASC NULLS LAST, id ASC"#,
    )
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    let mut hosts: HashMap<Uuid, Vec<String>> = HashMap::new();
    let mut main_host: HashMap<Uuid, String> = HashMap::new();
    let mut redirects: HashMap<Uuid, Vec<String>> = HashMap::new();
    for (tid, host, status, primary, role) in domains {
        if primary {
            main_host.insert(tid, host.clone());
        }
        if status == "VERIFIED" || status == "ACTIVE" {
            hosts.entry(tid).or_default().push(host.clone());
            if role == "REDIRECT" {
                redirects.entry(tid).or_default().push(host);
            }
        }
    }
    let mut addon_features: HashMap<Uuid, Vec<String>> = HashMap::new();
    for (tid, features) in addons {
        addon_features
            .entry(tid)
            .or_default()
            .extend(strings(&features));
    }
    let mut unlocks: HashMap<Uuid, Vec<String>> = HashMap::new();
    for (tid, effect) in purchases {
        // Node unlockFeaturesOf: effect.features array (verify golden).
        unlocks
            .entry(tid)
            .or_default()
            .extend(strings(&effect["features"]));
    }

    Ok(bases
        .iter()
        .map(|base| {
            let tid = base["id"]
                .as_str()
                .and_then(|s| s.parse::<Uuid>().ok())
                .unwrap_or(Uuid::nil());
            let payment_pending = base["status"] == "PAYMENT_PENDING"
                || base["subscription"]["status"] == "PAYMENT_PENDING";
            let features = effective_features(
                &strings(&base["planFeatures"]),
                addon_features.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                unlocks.get(&tid).map(Vec::as_slice).unwrap_or(&[]),
                payment_pending,
                base["isSystem"].as_bool().unwrap_or(false),
            );
            registry_record(
                base,
                hosts.get(&tid).cloned().unwrap_or_default(),
                main_host.get(&tid).cloned(),
                redirects.get(&tid).cloned().unwrap_or_default(),
                features,
                base["planLimits"].clone(),
            )
        })
        .collect())
}

/// Resolve by slug: {tenantId, slug, status} or None.
pub async fn tenant_by_slug(
    conn: &mut PgConnection,
    slug: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Uuid, String, String)> =
        sqlx::query_as(r#"SELECT id, slug, status::text FROM "Tenant" WHERE slug = $1 LIMIT 1"#)
            .bind(slug)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|(id, slug, status)| json!({"tenantId": id, "slug": slug, "status": status})))
}

/// Resolve by custom domain host (usable rule applied by caller SQL).
pub async fn tenant_by_domain(
    conn: &mut PgConnection,
    host: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Uuid, String, String)> = sqlx::query_as(
        r#"SELECT t.id, t.slug, t.status::text
           FROM "TenantDomain" d JOIN "Tenant" t ON t.id = d."tenantId"
           WHERE d.host = $1
             AND (d.type = 'SUBDOMAIN' OR d.status IN ('VERIFIED', 'ACTIVE'))
           LIMIT 1"#,
    )
    .bind(host)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|(id, slug, status)| json!({"tenantId": id, "slug": slug, "status": status})))
}
