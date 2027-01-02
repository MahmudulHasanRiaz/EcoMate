//! Tenant domains SQL (Node domains.drizzle.ts +
//! domains.secret.drizzle.ts). Domain rows returned to the
//! operator carry verificationToken exactly as Node's console
//! shapes do (DNS-token UI); it is never logged or audited here.

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::pure::wall_ms;
use super::repo::{db_err, uuid_from_text};
use super::repo_lifecycle::{conflict, tenant_not_found, unique_or_db};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn domain_not_found() -> ApiError {
    ApiError::not_found("Domain")
}

/// Token-bearing domain JSON for alias `d` (Node TOKEN_COLUMNS).
const DOMAIN_JSON: &str = r#"jsonb_build_object(
    'id', d.id, 'tenantId', d."tenantId", 'host', d.host, 'type', d.type,
    'baseDomain', d."baseDomain", 'isPrimary', d."isPrimary",
    'role', d.role, 'isApex', d."isApex",
    'makePrimaryOnVerify', d."makePrimaryOnVerify",
    'verificationToken', d."verificationToken", 'status', d.status,
    'tlsStatus', d."tlsStatus",
    'verifiedAt', to_char(d."verifiedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lastCheckedAt', to_char(d."lastCheckedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(d."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(d."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// Attach redirectToHost (Node withRedirectTargets/enrichOne).
fn with_redirect(mut rows: Vec<Value>) -> Vec<Value> {
    let main = rows
        .iter()
        .find(|r| r.get("isPrimary").and_then(Value::as_bool) == Some(true))
        .and_then(|r| r.get("host"))
        .and_then(Value::as_str)
        .map(str::to_string);
    for row in &mut rows {
        let target = if row.get("role").and_then(Value::as_str) == Some("REDIRECT") {
            main.clone().map(Value::String).unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        if let Some(obj) = row.as_object_mut() {
            obj.insert("redirectToHost".into(), target);
        }
    }
    rows
}

/// Main host for tenant (Node mainHostForTenant).
pub async fn main_host(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Option<String>, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT host FROM "TenantDomain"
           WHERE "tenantId"::text = $1::text AND "isPrimary" = true
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(tenant_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

async fn enrich(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    mut row: Value,
) -> Result<Value, ApiError> {
    let target = if row.get("role").and_then(Value::as_str) == Some("REDIRECT") {
        main_host(conn, tenant_id)
            .await?
            .map(Value::String)
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    if let Some(obj) = row.as_object_mut() {
        obj.insert("redirectToHost".into(), target);
    }
    Ok(row)
}

/// Feature-gate tenant read (Node tenantFeatureGateRow): slug +
/// plan features + subscription plan features + active add-on
/// slug/features + applied feature-unlock effects.
pub struct FeatureGate {
    pub slug: String,
    pub plan_features: Option<Value>,
    pub add_on_features: Vec<String>,
    pub unlock_features: Vec<String>,
    /// Per-tenant feature override state for custom_domain:
    /// Some(true) granted, Some(false) removed, None = none.
    pub custom_domain_override: Option<bool>,
}

/// MODULE_ADDON_FEATURES (features/effective-features.ts).
fn module_addon_features(slug: &str) -> &'static [&'static str] {
    match slug.to_lowercase().as_str() {
        "storefront" => &["storefront", "admin_stores"],
        "admin-unified-inbox" => &[
            "admin_unified_inbox",
            "inbox_facebook",
            "inbox_instagram",
            "inbox_whatsapp",
            "inbox_tiktok",
            "inbox_website_chat",
        ],
        "pos-system" => &["pos_system"],
        "admin-hr" => &["admin_hr"],
        "admin-accounting" => &["admin_accounting"],
        "admin-landing-pages" => &["admin_landing_pages"],
        _ => &[],
    }
}

#[allow(clippy::type_complexity)]
pub async fn feature_gate(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    now_ms: i64,
) -> Result<Option<FeatureGate>, ApiError> {
    let row: Option<(String, Option<Value>, Option<String>, Option<Value>)> = sqlx::query_as(
        r#"SELECT t.slug, to_jsonb(pv.features), s.id, to_jsonb(spv.features)
           FROM "Tenant" t
           LEFT JOIN "PlanVersion" pv ON pv.id::text = t."planVersionId"::text
           LEFT JOIN "Subscription" s ON s."tenantId"::text = t.id::text
           LEFT JOIN "PlanVersion" spv ON spv.id::text = s."planVersionId"::text
           WHERE t.id = $1 LIMIT 1"#,
    )
    .bind(tenant_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((slug, pv_features, sub_id, spv_features)) = row else {
        return Ok(None);
    };
    // Node: subscription plan features win over tenant plan features.
    let plan_features = if sub_id.is_some() {
        spv_features.or(pv_features)
    } else {
        pv_features
    };
    let mut add_on_features: Vec<String> = Vec::new();
    if let Some(sub_id) = sub_id {
        let rows: Vec<(String, Value)> = sqlx::query_as(
            r#"SELECT a.slug, to_jsonb(a.features) FROM "SubscriptionAddOn" sa
               JOIN "AddOn" a ON a.id::text = sa."addOnId"::text
               WHERE sa."subscriptionId" = $1
                 AND sa."startedAt" <= $2::timestamp
                 AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp)
               ORDER BY sa."startedAt" ASC, sa.id ASC"#,
        )
        .bind(sub_id)
        .bind(wall_ms(now_ms))
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (slug, features) in rows {
            add_on_features.extend(module_addon_features(&slug).iter().map(|s| s.to_string()));
            if let Some(list) = features.as_array() {
                add_on_features.extend(list.iter().filter_map(|f| f.as_str().map(str::to_string)));
            }
        }
    }
    let purchases: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT to_jsonb(effect) FROM "TenantPurchase"
           WHERE "tenantId"::text = $1::text AND status = 'APPLIED'::"PurchaseStatus"
             AND type = 'FEATURE_UNLOCK'::"PurchaseType"
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(tenant_id.to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut unlock_features: Vec<String> = Vec::new();
    for (effect,) in purchases {
        if let Some(list) = effect.get("features").and_then(Value::as_array) {
            unlock_features.extend(list.iter().filter_map(|f| f.as_str().map(str::to_string)));
        }
    }
    Ok(Some(FeatureGate {
        slug,
        plan_features,
        add_on_features,
        unlock_features,
        custom_domain_override: crate::tenant_features::repo::load(conn, &tenant_id.to_string())
            .await?
            .state_of("custom_domain"),
    }))
}

/// Node assertCustomDomainFeature: no plan = allowed; else the
/// effective union must carry custom_domain ('*' expands to the
/// catalogue minus explicit-only keys, which includes it).
/// Dependency-closure pruning of custom_domain is not modelled
/// (no prerequisite chain is known for it in Node evidence here).
pub fn assert_custom_domain_feature(gate: &FeatureGate) -> Result<(), ApiError> {
    // Per-tenant override wins over every other source: a
    // disabled override removes custom domains even when the
    // plan/add-on grants them; an enabled override grants them
    // even with no plan.
    match gate.custom_domain_override {
        Some(true) => return Ok(()),
        Some(false) => {
            return Err(ApiError(HttpError::forbidden(
                "The current plan does not include custom domains",
            )));
        }
        None => {}
    }
    let Some(plan) = &gate.plan_features else {
        return Ok(());
    };
    let plan_list: Vec<&str> = plan
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let has = plan_list.contains(&"*")
        || plan_list.contains(&"custom_domain")
        || gate.add_on_features.iter().any(|f| f == "custom_domain")
        || gate.unlock_features.iter().any(|f| f == "custom_domain");
    if has {
        Ok(())
    } else {
        Err(ApiError(HttpError::forbidden(
            "The current plan does not include custom domains",
        )))
    }
}

/// List domains (Node list: requireTenant, primary first).
pub async fn list_domains(conn: &mut PgConnection, tenant_id: Uuid) -> Result<Value, ApiError> {
    let exists: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1"#)
            .bind(tenant_id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if exists.is_none() {
        return Err(tenant_not_found());
    }
    let sql = format!(
        r#"SELECT {DOMAIN_JSON} AS j FROM "TenantDomain" d
           WHERE d."tenantId"::text = $1::text
           ORDER BY d."isPrimary" DESC, d."createdAt" ASC, d.id ASC"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id.to_string())
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(Value::Array(with_redirect(
        rows.into_iter().map(|r| r.0).collect(),
    )))
}

/// Guard row incl. token (Node domainTokenGuardRow).
pub async fn guard_domain(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    domain_id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {DOMAIN_JSON} AS j FROM "TenantDomain" d
           WHERE d.id = $1 AND d."tenantId"::text = $2::text LIMIT 1"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id.to_string())
        .bind(tenant_id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Insert domain (Node insertDomainRow; 23505 -> 409 assigned).
#[allow(clippy::too_many_arguments)]
pub async fn insert_domain(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    host: &str,
    domain_type: &str,
    token: Option<&str>,
    role: &str,
    is_apex: bool,
    make_primary: bool,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"INSERT INTO "TenantDomain" AS d (id, "tenantId", host, type,
             "baseDomain", "isPrimary", role, "isApex", "makePrimaryOnVerify",
             "verificationToken", status, "tlsStatus", "verifiedAt",
             "lastCheckedAt", "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4::"TenantDomainType",NULL,false,
             $5::"TenantDomainRole",$6,$7,$8,
             'PENDING'::"TenantDomainStatus",NULL,NULL,NULL,
             $9::timestamp,$9::timestamp)
           RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(Uuid::new_v4().to_string())
        .bind(tenant_id.to_string())
        .bind(host)
        .bind(domain_type)
        .bind(role)
        .bind(is_apex)
        .bind(make_primary)
        .bind(token)
        .bind(wall_ms(now_ms))
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| unique_or_db(e, "Domain is already assigned"))?;
    enrich(conn, tenant_id, row.0).await
}

/// Siblings census for verify promotion (Node domainSiblings).
pub async fn siblings(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Vec<(Uuid, String, String, bool)>, ApiError> {
    let rows: Vec<(String, String, String, bool)> = sqlx::query_as(
        r#"SELECT id, type::text, status::text, "isPrimary" FROM "TenantDomain"
           WHERE "tenantId"::text = $1::text ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(tenant_id.to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    rows.into_iter()
        .map(|(id, ty, status, primary)| Ok((uuid_from_text(&id)?, ty, status, primary)))
        .collect()
}

/// Verify failed: stamp lastCheckedAt + isApex (markDomainChecked).
pub async fn mark_checked(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    domain_id: Uuid,
    is_apex: bool,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d SET "lastCheckedAt" = $2::timestamp,
             "isApex" = $3, "updatedAt" = $2::timestamp
           WHERE d.id = $1 RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id.to_string())
        .bind(wall_ms(now_ms))
        .bind(is_apex)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(domain_not_found)?.0;
    enrich(conn, tenant_id, row).await
}

/// Persist a real TLS probe result: tlsStatus + lastCheckedAt
/// move together (console truth, never stale NULL).
pub async fn stamp_tls(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    domain_id: Uuid,
    tls_status: &str,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d SET "tlsStatus" = $2,
             "lastCheckedAt" = $3::timestamp, "updatedAt" = $3::timestamp
           WHERE d.id = $1 RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id.to_string())
        .bind(tls_status)
        .bind(wall_ms(now_ms))
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(domain_not_found)?.0;
    enrich(conn, tenant_id, row).await
}

/// Verify success (Node verifyDomainRow): optional demote + promote.
/// `tls_status` is probed truth from the caller, not a guess.
pub async fn verify_domain(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    domain_id: Uuid,
    is_apex: bool,
    promote: bool,
    now_ms: i64,
    tls_status: &str,
) -> Result<Value, ApiError> {
    if promote {
        sqlx::query(
            r#"UPDATE "TenantDomain" SET "isPrimary" = false,
                 "updatedAt" = $3::timestamp
               WHERE "tenantId"::text = $1::text AND id <> $2"#,
        )
        .bind(tenant_id.to_string())
        .bind(domain_id.to_string())
        .bind(wall_ms(now_ms))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d SET
             status = 'VERIFIED'::"TenantDomainStatus",
             "verifiedAt" = $2::timestamp, "lastCheckedAt" = $2::timestamp,
             "tlsStatus" = $5, "isPrimary" = $3, "isApex" = $4,
             "makePrimaryOnVerify" = false, "updatedAt" = $2::timestamp
           WHERE d.id = $1 RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id.to_string())
        .bind(wall_ms(now_ms))
        .bind(promote)
        .bind(is_apex)
        .bind(tls_status)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(domain_not_found)?.0;
    enrich(conn, tenant_id, row).await
}

/// Set main (Node setMainDomainRow).
pub async fn set_main(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    domain_id: Uuid,
    now_ms: i64,
) -> Result<Value, ApiError> {
    sqlx::query(
        r#"UPDATE "TenantDomain" SET "isPrimary" = false,
             "updatedAt" = $3::timestamp
           WHERE "tenantId"::text = $1::text AND id <> $2"#,
    )
    .bind(tenant_id.to_string())
    .bind(domain_id.to_string())
    .bind(wall_ms(now_ms))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d SET "isPrimary" = true,
             role = 'STANDARD'::"TenantDomainRole",
             "makePrimaryOnVerify" = false, "updatedAt" = $2::timestamp
           WHERE d.id = $1 RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id.to_string())
        .bind(wall_ms(now_ms))
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut row = row.ok_or_else(domain_not_found)?.0;
    if let Some(obj) = row.as_object_mut() {
        obj.insert("redirectToHost".into(), Value::Null);
    }
    Ok(row)
}

/// Set redirect role (Node setDomainRedirectRow).
pub async fn set_redirect(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    domain_id: Uuid,
    enabled: bool,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d
           SET role = $2::"TenantDomainRole", "updatedAt" = $3::timestamp
           WHERE d.id = $1 RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id.to_string())
        .bind(if enabled { "REDIRECT" } else { "STANDARD" })
        .bind(wall_ms(now_ms))
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(domain_not_found)?.0;
    enrich(conn, tenant_id, row).await
}

/// Remove guards + delete (Node remove + removeDomainRow).
pub async fn remove_domain(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    domain_id: Uuid,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let domain = guard_domain(conn, tenant_id, domain_id)
        .await?
        .ok_or_else(domain_not_found)?;
    if domain.get("type").and_then(Value::as_str) != Some("CUSTOM") {
        return Err(super::repo_lifecycle::bad(
            "The primary tenant subdomain cannot be removed",
        ));
    }
    let was_primary = domain.get("isPrimary").and_then(Value::as_bool) == Some(true);
    if was_primary {
        let (count,): (i64,) = sqlx::query_as(
            r#"SELECT count(*) FROM "TenantDomain"
               WHERE "tenantId"::text = $1::text AND role = 'REDIRECT'::"TenantDomainRole"
                 AND id <> $2"#,
        )
        .bind(tenant_id.to_string())
        .bind(domain_id.to_string())
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        if count > 0 {
            return Err(conflict(
                "Redirect domains point to this main domain — make another domain main or remove the redirects first",
            ));
        }
    }
    let deleted: Option<(String,)> =
        sqlx::query_as(r#"DELETE FROM "TenantDomain" WHERE id = $1 RETURNING id"#)
            .bind(domain_id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if deleted.is_none() {
        return Err(domain_not_found());
    }
    if was_primary {
        let sub: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "TenantDomain"
               WHERE "tenantId"::text = $1::text AND type = 'SUBDOMAIN'::"TenantDomainType"
               ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
        )
        .bind(tenant_id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if let Some((sub_id,)) = sub {
            sqlx::query(
                r#"UPDATE "TenantDomain" SET "isPrimary" = true,
                     "updatedAt" = $2::timestamp WHERE id = $1"#,
            )
            .bind(sub_id)
            .bind(wall_ms(now_ms))
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    Ok(json!({"deleted": true, "domainId": domain_id}))
}
