//! Domains SQL (Node domains.drizzle.ts +
//! domains.secret.drizzle.ts + domain-config.drizzle.ts).
//! Token-bearing rows are returned only on the surfaces Node
//! returns them (console listAll/recheck, internal list/add/
//! recheck DNS instructions); the token is never logged.
//! UUID binds carry $n::uuid; ids decode ::text.

use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::rowjson::{db_err, wall_now};
use ecomate_core::error::HttpError;

/// Domain not found (Node message).
pub fn domain_not_found() -> ApiError {
    ApiError(HttpError::not_found("Domain not found"))
}

/// Tenant not found (Node message).
pub fn tenant_not_found() -> ApiError {
    ApiError(HttpError::not_found("Tenant not found"))
}

/// Token-bearing domain JSON for alias `d` (Node TOKEN_COLUMNS).
const DOMAIN_JSON: &str = r#"jsonb_build_object(
    'id', d.id::text, 'tenantId', d."tenantId"::text, 'host', d.host,
    'type', d.type::text, 'baseDomain', d."baseDomain",
    'isPrimary', d."isPrimary", 'role', d.role::text,
    'isApex', d."isApex", 'makePrimaryOnVerify', d."makePrimaryOnVerify",
    'verificationToken', d."verificationToken", 'status', d.status::text,
    'tlsStatus', d."tlsStatus",
    'verifiedAt', to_char(d."verifiedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lastCheckedAt', to_char(d."lastCheckedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(d."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(d."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'websiteId', to_jsonb(d)->>'websiteId',
    'websiteRole', to_jsonb(d)->>'websiteRole')"#;

/// Stored `domains` setting value (null when absent; legacy
/// string rows JSON-parsed like Node).
pub async fn domains_setting(conn: &mut PgConnection) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = 'domains' LIMIT 1"#)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|(value,)| match value {
        Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
        other => other,
    }))
}

/// Upsert the domains config (Node upsertDomainConfigSetting).
pub async fn upsert_domains_setting(
    conn: &mut PgConnection,
    value: &Value,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "PlatformSetting" (key, value, "updatedAt")
           VALUES ('domains', $1::jsonb, $2::timestamp)
           ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt""#,
    )
    .bind(value)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Main host for one website of a tenant (Phase 8): the website's
/// PRIMARY-role host, else its isPrimary host, else its
/// SUBDOMAIN_FALLBACK host — never another website's main host.
/// websiteId/websiteRole read via to_jsonb so pre-Phase-1-DDL
/// production (website_id None) keeps the legacy tenant main host.
pub async fn main_host_for_website(
    conn: &mut PgConnection,
    tenant_id: &str,
    website_id: Option<&str>,
) -> Result<Option<String>, ApiError> {
    let Some(website_id) = website_id.filter(|w| !w.is_empty()) else {
        return main_host(conn, tenant_id).await;
    };
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT host FROM "TenantDomain"
           WHERE "tenantId"::text = $1::text
             AND to_jsonb("TenantDomain")->>'websiteId' = $2::text
           ORDER BY CASE
                      WHEN to_jsonb("TenantDomain")->>'websiteRole' = 'PRIMARY'
                           AND type = 'CUSTOM' THEN 0
                      WHEN "isPrimary" = true AND type = 'CUSTOM' THEN 1
                      WHEN to_jsonb("TenantDomain")->>'websiteRole'
                           = 'SUBDOMAIN_FALLBACK' THEN 2
                      WHEN type = 'SUBDOMAIN' THEN 3
                      ELSE 4 END,
                    "createdAt" ASC, id ASC
           LIMIT 1"#,
    )
    .bind(tenant_id)
    .bind(website_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Main host for tenant (Node mainHostForTenant).
pub async fn main_host(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<String>, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT host FROM "TenantDomain"
           WHERE "tenantId"::text = $1::text AND "isPrimary" = true
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

async fn enrich(
    conn: &mut PgConnection,
    tenant_id: &str,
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

/// Attach redirectToHost to a tenant's rows (withRedirectTargets).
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

/// Feature-gate tenant read (Node tenantFeatureGateRow).
#[allow(dead_code)]
pub struct FeatureGate {
    /// Tenant slug.
    pub slug: String,
    /// Effective plan features (subscription wins), None = no plan.
    pub plan_features: Option<Value>,
    /// Active add-on features (incl. module slug expansion).
    pub add_on_features: Vec<String>,
    /// Applied feature-unlock features.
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

/// Load the feature gate; None = tenant absent.
#[allow(clippy::type_complexity)]
pub async fn feature_gate(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Option<FeatureGate>, ApiError> {
    let row: Option<(String, Option<Value>, Option<String>, Option<Value>)> = sqlx::query_as(
        r#"SELECT t.slug, to_jsonb(pv.features), s.id::text, to_jsonb(spv.features)
           FROM "Tenant" t
           LEFT JOIN "PlanVersion" pv ON pv.id::text = t."planVersionId"::text
           LEFT JOIN "Subscription" s ON s."tenantId"::text = t.id::text
           LEFT JOIN "PlanVersion" spv ON spv.id::text = s."planVersionId"::text
           WHERE t.id::text = $1::text LIMIT 1"#,
    )
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((slug, pv_features, sub_id, spv_features)) = row else {
        return Ok(None);
    };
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
               WHERE sa."subscriptionId"::text = $1::text
                 AND sa."startedAt" <= $2::timestamp
                 AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp)
               ORDER BY sa."startedAt" ASC, sa.id ASC"#,
        )
        .bind(sub_id)
        .bind(wall_now())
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
    .bind(tenant_id)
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
        custom_domain_override: crate::tenant_features::repo::load(conn, tenant_id)
            .await?
            .state_of("custom_domain"),
    }))
}

/// Node assertCustomDomainFeature: no plan = allowed; else the
/// effective union must carry custom_domain.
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

/// Tenant existence (Node requireTenant).
pub async fn tenant_exists(conn: &mut PgConnection, tenant_id: &str) -> Result<bool, ApiError> {
    let row: Option<(String,)> =
        sqlx::query_as(r#"SELECT id::text FROM "Tenant" WHERE id::text = $1::text LIMIT 1"#)
            .bind(tenant_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(row.is_some())
}

/// List a tenant's domains incl. token (Node list()).
pub async fn list_domains(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {DOMAIN_JSON} AS j FROM "TenantDomain" d
           WHERE d."tenantId"::text = $1::text
           ORDER BY d."isPrimary" DESC, d."createdAt" ASC, d.id ASC"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(with_redirect(rows.into_iter().map(|r| r.0).collect()))
}

fn escape_like(value: &str) -> String {
    value
        .chars()
        .flat_map(|c| {
            if matches!(c, '\\' | '%' | '_') {
                vec!['\\', c]
            } else {
                vec![c]
            }
        })
        .collect()
}

/// Console listAll page (Node domainTokenPage + primaries census).
pub async fn list_all(
    conn: &mut PgConnection,
    status: Option<&str>,
    search: Option<&str>,
    page: i64,
    limit: i64,
) -> Result<Value, ApiError> {
    let pattern = search.map(|s| format!("%{}%", escape_like(s)));
    let (total,): (i64,) = sqlx::query_as(
        r#"SELECT count(*) FROM "TenantDomain" d
           JOIN "Tenant" t ON t.id::text = d."tenantId"::text
           WHERE ($1::text IS NULL OR d.status = $1::"TenantDomainStatus")
             AND ($2::text IS NULL OR d.host ILIKE $2 ESCAPE '\'
                  OR t.name ILIKE $2 ESCAPE '\' OR t.slug ILIKE $2 ESCAPE '\')"#,
    )
    .bind(status)
    .bind(pattern.as_deref())
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"SELECT jsonb_build_object(
             'domain', {DOMAIN_JSON},
             'tenant', jsonb_build_object(
               'id', t.id::text, 'name', t.name, 'slug', t.slug)) AS j
           FROM "TenantDomain" d JOIN "Tenant" t ON t.id::text = d."tenantId"::text
           WHERE ($1::text IS NULL OR d.status = $1::"TenantDomainStatus")
             AND ($2::text IS NULL OR d.host ILIKE $2 ESCAPE '\'
                  OR t.name ILIKE $2 ESCAPE '\' OR t.slug ILIKE $2 ESCAPE '\')
           ORDER BY d.status ASC, d."createdAt" DESC, d.id DESC
           LIMIT $3 OFFSET $4"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(status)
        .bind(pattern.as_deref())
        .bind(limit)
        .bind((page - 1) * limit)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut data: Vec<Value> = Vec::new();
    let mut tenant_ids: Vec<String> = Vec::new();
    for (row,) in rows {
        let mut domain = row.get("domain").cloned().unwrap_or(Value::Null);
        if let Some(obj) = domain.as_object_mut() {
            obj.insert(
                "tenant".into(),
                row.get("tenant").cloned().unwrap_or(Value::Null),
            );
        }
        if let Some(tid) = domain.get("tenantId").and_then(Value::as_str)
            && !tenant_ids.iter().any(|x| x == tid)
        {
            tenant_ids.push(tid.to_string());
        }
        data.push(domain);
    }
    // Primaries census for redirectToHost (Node primaryHostsForTenants).
    let mut main_by_tenant: Vec<(String, String)> = Vec::new();
    if !tenant_ids.is_empty() {
        let primaries: Vec<(String, String)> = sqlx::query_as(
            r#"SELECT "tenantId"::text, host FROM "TenantDomain"
               WHERE "tenantId"::text = ANY($1::text[]) AND "isPrimary" = true
               ORDER BY "createdAt" ASC, id ASC"#,
        )
        .bind(&tenant_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        for (tid, host) in primaries {
            if !main_by_tenant.iter().any(|(x, _)| *x == tid) {
                main_by_tenant.push((tid, host));
            }
        }
    }
    for row in &mut data {
        let target = if row.get("role").and_then(Value::as_str) == Some("REDIRECT") {
            let tid = row.get("tenantId").and_then(Value::as_str).unwrap_or("");
            main_by_tenant
                .iter()
                .find(|(x, _)| x == tid)
                .map(|(_, h)| Value::String(h.clone()))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        if let Some(obj) = row.as_object_mut() {
            obj.insert("redirectToHost".into(), target);
        }
    }
    let total_pages = if limit > 0 {
        (total + limit - 1) / limit
    } else {
        0
    };
    Ok(json!({
        "data": data,
        "meta": {
            "page": page, "limit": limit, "total": total,
            "totalPages": total_pages,
        },
    }))
}

/// Guard row incl. token (Node domainTokenGuardRow).
pub async fn guard_domain(
    conn: &mut PgConnection,
    tenant_id: &str,
    domain_id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {DOMAIN_JSON} AS j FROM "TenantDomain" d
           WHERE d.id::text = $1::text AND d."tenantId"::text = $2::text LIMIT 1"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id)
        .bind(tenant_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Guard row by id alone (Node domainGuardById, console recheck).
pub async fn guard_domain_by_id(
    conn: &mut PgConnection,
    domain_id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {DOMAIN_JSON} AS j FROM "TenantDomain" d
           WHERE d.id::text = $1::text LIMIT 1"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Owned-domain check (Node ownedDomainId).
pub async fn owned_domain(
    conn: &mut PgConnection,
    tenant_id: &str,
    domain_id: &str,
) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id::text FROM "TenantDomain"
           WHERE id::text = $1::text AND "tenantId"::text = $2::text LIMIT 1"#,
    )
    .bind(domain_id)
    .bind(tenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

/// Insert domain (Node insertDomainRow; 23505 -> 409 assigned).
#[allow(clippy::too_many_arguments)]
pub async fn insert_domain(
    conn: &mut PgConnection,
    tenant_id: &str,
    host: &str,
    domain_type: &str,
    token: Option<&str>,
    role: &str,
    is_apex: bool,
    make_primary: bool,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"INSERT INTO "TenantDomain" AS d (id, "tenantId", host, type,
             "baseDomain", "isPrimary", role, "isApex", "makePrimaryOnVerify",
             "verificationToken", status, "tlsStatus", "verifiedAt",
             "lastCheckedAt", "createdAt", "updatedAt")
           VALUES ($1::uuid,$2::uuid,$3,$4::"TenantDomainType",NULL,false,
             $5::"TenantDomainRole",$6,$7,$8,
             'PENDING'::"TenantDomainStatus",NULL,NULL,NULL,
             $9::timestamp,$9::timestamp)
           RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(crate::rowjson::new_id())
        .bind(tenant_id)
        .bind(host)
        .bind(domain_type)
        .bind(role)
        .bind(is_apex)
        .bind(make_primary)
        .bind(token)
        .bind(wall_now())
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error()
                .and_then(|d| d.code())
                .is_some_and(|c| c == "23505")
            {
                ApiError(HttpError::conflict("Domain is already assigned"))
            } else {
                db_err(e)
            }
        })?;
    enrich(conn, tenant_id, row.0).await
}

/// Claim a platform subdomain for one EcoMate Website
/// (`{tenant}-{website}.<primary>` for a secondary website).
/// Platform-owned: ACTIVE SUBDOMAIN_FALLBACK immediately, no
/// DNS verification and no custom-domain feature gate. The
/// previous fallback of the same website (e.g. a legacy bare
/// website-slug host) demotes to ALIAS so it canonicalises to
/// the tenant-prefixed host instead of competing as main.
/// Idempotent for the same tenant+website; a host owned by
/// another tenant/website conflicts, never transfers.
pub async fn claim_platform_subdomain(
    conn: &mut PgConnection,
    tenant_id: &str,
    website_id: &str,
    host: &str,
    base_domain: &str,
) -> Result<Value, ApiError> {
    let existing: Option<(String, Option<String>, String)> = sqlx::query_as(
        r#"SELECT "tenantId"::text, to_jsonb("TenantDomain")->>'websiteId',
                  type::text
           FROM "TenantDomain" WHERE host = $1 LIMIT 1"#,
    )
    .bind(host)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((owner_tenant, owner_website, kind)) = existing {
        let adoptable = owner_tenant == tenant_id
            && kind == "SUBDOMAIN"
            && (owner_website.as_deref() == Some(website_id) || owner_website.is_none());
        if !adoptable {
            return Err(ApiError(HttpError::conflict("Domain is already assigned")));
        }
        sqlx::query(
            r#"UPDATE "TenantDomain"
               SET "websiteId" = $2, "websiteRole" = 'SUBDOMAIN_FALLBACK',
                   status = 'ACTIVE'::"TenantDomainStatus",
                   "baseDomain" = $3, "updatedAt" = now()
               WHERE host = $1"#,
        )
        .bind(host)
        .bind(website_id)
        .bind(base_domain)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    } else {
        sqlx::query(
            r#"INSERT INTO "TenantDomain" (id, "tenantId", host, type,
                 "baseDomain", "isPrimary", role, "isApex",
                 "makePrimaryOnVerify", "verificationToken", status,
                 "tlsStatus", "verifiedAt", "lastCheckedAt",
                 "createdAt", "updatedAt", "websiteId", "websiteRole")
               VALUES ($1::uuid, $2::uuid, $3, 'SUBDOMAIN'::"TenantDomainType",
                 $4, false, 'STANDARD'::"TenantDomainRole", false, false,
                 NULL, 'ACTIVE'::"TenantDomainStatus", NULL, now(), NULL,
                 now(), now(), $5, 'SUBDOMAIN_FALLBACK')"#,
        )
        .bind(crate::rowjson::new_id())
        .bind(tenant_id)
        .bind(host)
        .bind(base_domain)
        .bind(website_id)
        .execute(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error()
                .and_then(|d| d.code())
                .is_some_and(|c| c == "23505")
            {
                ApiError(HttpError::conflict("Domain is already assigned"))
            } else {
                db_err(e)
            }
        })?;
    }
    // One fallback per website: the claimed host is it now.
    sqlx::query(
        r#"UPDATE "TenantDomain" SET "websiteRole" = 'ALIAS', "updatedAt" = now()
           WHERE "websiteId" = $1 AND host <> $2
             AND "websiteRole" = 'SUBDOMAIN_FALLBACK'"#,
    )
    .bind(website_id)
    .bind(host)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql =
        format!(r#"SELECT {DOMAIN_JSON} AS j FROM "TenantDomain" AS d WHERE d.host = $1 LIMIT 1"#);
    let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(host)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    enrich(conn, tenant_id, row.0).await
}

/// Siblings census for verify promotion (Node domainSiblings).
pub async fn siblings(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Vec<(String, String, String, bool)>, ApiError> {
    sqlx::query_as(
        r#"SELECT id::text, type::text, status::text, "isPrimary"
           FROM "TenantDomain" WHERE "tenantId"::text = $1::text
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Verify failed: stamp lastCheckedAt + isApex (markDomainChecked).
pub async fn mark_checked(
    conn: &mut PgConnection,
    tenant_id: &str,
    domain_id: &str,
    is_apex: bool,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d SET "lastCheckedAt" = $2::timestamp,
             "isApex" = $3, "updatedAt" = $2::timestamp
           WHERE d.id::text = $1::text RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id)
        .bind(wall_now())
        .bind(is_apex)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(domain_not_found)?.0;
    enrich(conn, tenant_id, row).await
}

/// Persist a real TLS probe result: tlsStatus + lastCheckedAt
/// move together, so console display is probed truth, never a
/// stale NULL rendered as "not issued / never checked".
pub async fn stamp_tls(
    conn: &mut PgConnection,
    tenant_id: &str,
    domain_id: &str,
    tls_status: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d SET "tlsStatus" = $2,
             "lastCheckedAt" = $3::timestamp, "updatedAt" = $3::timestamp
           WHERE d.id::text = $1::text RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id)
        .bind(tls_status)
        .bind(wall_now())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(domain_not_found)?.0;
    enrich(conn, tenant_id, row).await
}

/// Verify success (Node verifyDomainRow): optional demote + promote.
/// `tls_status` is the probed truth from the caller (ACTIVE when
/// the handshake already serves, PENDING while issuing) — never
/// a hardcoded guess.
pub async fn verify_domain(
    conn: &mut PgConnection,
    tenant_id: &str,
    domain_id: &str,
    is_apex: bool,
    promote: bool,
    tls_status: &str,
) -> Result<Value, ApiError> {
    if promote {
        sqlx::query(
            r#"UPDATE "TenantDomain" SET "isPrimary" = false,
                 "updatedAt" = $3::timestamp
               WHERE "tenantId"::text = $1::text AND id::text <> $2::text"#,
        )
        .bind(tenant_id)
        .bind(domain_id)
        .bind(wall_now())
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
           WHERE d.id::text = $1::text RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id)
        .bind(wall_now())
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
    tenant_id: &str,
    domain_id: &str,
) -> Result<Value, ApiError> {
    sqlx::query(
        r#"UPDATE "TenantDomain" SET "isPrimary" = false,
             "updatedAt" = $3::timestamp
           WHERE "tenantId"::text = $1::text AND id::text <> $2::text"#,
    )
    .bind(tenant_id)
    .bind(domain_id)
    .bind(wall_now())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d SET "isPrimary" = true,
             role = 'STANDARD'::"TenantDomainRole",
             "makePrimaryOnVerify" = false, "updatedAt" = $2::timestamp
           WHERE d.id::text = $1::text RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id)
        .bind(wall_now())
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
    tenant_id: &str,
    domain_id: &str,
    enabled: bool,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"UPDATE "TenantDomain" AS d
           SET role = $2::"TenantDomainRole", "updatedAt" = $3::timestamp
           WHERE d.id::text = $1::text RETURNING {DOMAIN_JSON} AS j"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(domain_id)
        .bind(if enabled { "REDIRECT" } else { "STANDARD" })
        .bind(wall_now())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let row = row.ok_or_else(domain_not_found)?.0;
    enrich(conn, tenant_id, row).await
}

/// Remove guards + delete (Node remove + removeDomainRow).
pub async fn remove_domain(
    conn: &mut PgConnection,
    tenant_id: &str,
    domain_id: &str,
) -> Result<Value, ApiError> {
    let domain = guard_domain(conn, tenant_id, domain_id)
        .await?
        .ok_or_else(domain_not_found)?;
    if domain.get("type").and_then(Value::as_str) != Some("CUSTOM") {
        return Err(super::dto::bad(
            "The primary tenant subdomain cannot be removed",
        ));
    }
    let was_primary = domain.get("isPrimary").and_then(Value::as_bool) == Some(true);
    if was_primary {
        let (count,): (i64,) = sqlx::query_as(
            r#"SELECT count(*) FROM "TenantDomain"
               WHERE "tenantId"::text = $1::text AND role = 'REDIRECT'::"TenantDomainRole"
                 AND id::text <> $2::text"#,
        )
        .bind(tenant_id)
        .bind(domain_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
        if count > 0 {
            return Err(ApiError(HttpError::conflict(
                "Redirect domains point to this main domain — make another domain main or remove the redirects first",
            )));
        }
    }
    let deleted: Option<(String,)> = sqlx::query_as(
        r#"DELETE FROM "TenantDomain" WHERE id::text = $1::text RETURNING id::text"#,
    )
    .bind(domain_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if deleted.is_none() {
        return Err(domain_not_found());
    }
    if was_primary {
        let sub: Option<(String,)> = sqlx::query_as(
            r#"SELECT id::text FROM "TenantDomain"
               WHERE "tenantId"::text = $1::text AND type = 'SUBDOMAIN'::"TenantDomainType"
               ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
        )
        .bind(tenant_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if let Some((sub_id,)) = sub {
            sqlx::query(
                r#"UPDATE "TenantDomain" SET "isPrimary" = true,
                     "updatedAt" = $2::timestamp WHERE id::text = $1::text"#,
            )
            .bind(sub_id)
            .bind(wall_now())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    Ok(json!({"deleted": true, "domainId": domain_id}))
}

/// Probe read (Node probeDomainByHost): type + status only.
pub async fn probe_domain(
    conn: &mut PgConnection,
    host: &str,
) -> Result<Option<(String, String)>, ApiError> {
    sqlx::query_as(
        r#"SELECT type::text, status::text FROM "TenantDomain"
           WHERE host = $1 LIMIT 1"#,
    )
    .bind(host)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}

/// Edge redirect read (Node redirectDomainByHost + tenant status).
pub async fn redirect_domain(
    conn: &mut PgConnection,
    host: &str,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'tenantId', d."tenantId"::text,
             'websiteId', to_jsonb(d)->>'websiteId', 'type', d.type::text,
             'role', d.role::text, 'isPrimary', d."isPrimary",
             'status', d.status::text, 'tenantStatus', t.status::text) AS j
           FROM "TenantDomain" d JOIN "Tenant" t ON t.id::text = d."tenantId"::text
           WHERE d.host = $1 LIMIT 1"#,
    )
    .bind(host)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// TLS ask read (Node tlsDomainByHost + tenant status).
pub async fn tls_domain(
    conn: &mut PgConnection,
    host: &str,
) -> Result<Option<(String, String, String, String)>, ApiError> {
    sqlx::query_as(
        r#"SELECT d.type::text, d.status::text, t.status::text, d."tenantId"::text
           FROM "TenantDomain" d JOIN "Tenant" t ON t.id::text = d."tenantId"::text
           WHERE d.host = $1 LIMIT 1"#,
    )
    .bind(host)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)
}

/// Tenant status by slug (Node tenantStatusBySlug).
pub async fn tenant_status_by_slug(
    conn: &mut PgConnection,
    slug: &str,
) -> Result<Option<String>, ApiError> {
    let row: Option<(String,)> =
        sqlx::query_as(r#"SELECT status::text FROM "Tenant" WHERE slug = $1 LIMIT 1"#)
            .bind(slug)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Multiple EcoMate Website (Phase 3): a tenant's websites with
/// their domains. Domain = PRIMARY host, else SUBDOMAIN_FALLBACK
/// (configured-primary subdomain; never a literal domain here).
/// DELETED websites are excluded by the caller-facing list.
pub async fn list_websites(
    conn: &mut PgConnection,
    tenant_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', w.id, 'slug', w.slug, 'name', w.name,
             'status', w.status, 'isDefault', w."isDefault",
             'templateId', w."templateId",
             'templateVersion', w."templateVersion",
             'sortOrder', w."sortOrder",
             'domain', COALESCE(
               -- Serving main first: a verified custom PRIMARY.
               -- An unverified / TLS-pending custom domain must
               -- never become the Visit target while the
               -- subdomain fallback serves (SSL error); legacy
               -- subdomain rows may still carry role PRIMARY/ALIAS
               -- (pre-fix create / demotion), so type decides.
               (SELECT d.host FROM "TenantDomain" d
                 WHERE d."websiteId" = w.id AND d."websiteRole" = 'PRIMARY'
                   AND d.type = 'CUSTOM'
                   AND d.status IN ('VERIFIED', 'ACTIVE')
                   AND COALESCE(d."tlsStatus", 'ACTIVE') = 'ACTIVE'
                 LIMIT 1),
               (SELECT d.host FROM "TenantDomain" d
                 WHERE d."websiteId" = w.id AND d.type = 'SUBDOMAIN'
                 ORDER BY (d."websiteRole" = 'SUBDOMAIN_FALLBACK') DESC,
                          d."createdAt" ASC LIMIT 1),
               (SELECT d.host FROM "TenantDomain" d
                 WHERE d."websiteId" = w.id AND d."websiteRole" = 'PRIMARY'
                 LIMIT 1)),
             'domains', COALESCE(
               (SELECT jsonb_agg(jsonb_build_object(
                         'host', d.host, 'role', d."websiteRole",
                         'status', d.status, 'type', d.type,
                         'tlsStatus', d."tlsStatus")
                       ORDER BY d."createdAt" ASC)
                  FROM "TenantDomain" d WHERE d."websiteId" = w.id),
               '[]'::jsonb)) AS j
           FROM "Website" w
           WHERE w."tenantId"::text = $1::text AND w.status <> 'DELETED'
           ORDER BY w."isDefault" DESC, w."sortOrder" ASC, w."createdAt" ASC"#,
    )
    .bind(tenant_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|(j,)| j).collect())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tls_stamp_tests {
    use super::*;

    /// Recheck stamp: a subdomain row born tlsStatus/lastCheckedAt
    /// NULL persists probed ACTIVE + a real lastCheckedAt.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    async fn pg_domain_tls_stamp_persists_truth() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        let tenant = crate::rowjson::new_id();
        let domain = crate::rowjson::new_id();
        for stmt in [
            "CREATE TYPE pg_temp.\"TenantDomainType\" AS ENUM ('SUBDOMAIN','CUSTOM')".to_string(),
            "CREATE TYPE pg_temp.\"TenantDomainRole\" AS ENUM ('STANDARD','REDIRECT')".to_string(),
            "CREATE TYPE pg_temp.\"TenantDomainStatus\" AS ENUM \
             ('PENDING','VERIFIED','ACTIVE','FAILED','DISABLED')"
                .to_string(),
            "CREATE TEMP TABLE \"TenantDomain\" (id uuid, \"tenantId\" uuid, \
             host text, type \"TenantDomainType\", \"baseDomain\" text, \
             \"isPrimary\" bool, role \"TenantDomainRole\", \"isApex\" bool, \
             \"makePrimaryOnVerify\" bool, \"verificationToken\" text, \
             status \"TenantDomainStatus\", \"tlsStatus\" text, \
             \"verifiedAt\" timestamp, \"lastCheckedAt\" timestamp, \
             \"createdAt\" timestamp, \"updatedAt\" timestamp, \
             \"websiteId\" text, \"websiteRole\" text)"
                .to_string(),
            format!(
                "INSERT INTO \"TenantDomain\" VALUES ('{domain}','{tenant}',\
                 'demo.faah.net','SUBDOMAIN','faah.net',true,'STANDARD',false,\
                 false,NULL,'ACTIVE',NULL,NULL,NULL,now(),now(),NULL,NULL)"
            ),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt.as_str()))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let out = stamp_tls(&mut conn, &tenant, &domain, "ACTIVE")
            .await
            .expect("stamp");
        assert_eq!(out["tlsStatus"], "ACTIVE");
        assert!(out["lastCheckedAt"].is_string(), "lastCheckedAt stamped");
        let row: (String, bool) = sqlx::query_as(
            "SELECT \"tlsStatus\", \"lastCheckedAt\" IS NOT NULL FROM \"TenantDomain\"",
        )
        .fetch_one(&mut conn)
        .await
        .expect("row");
        assert_eq!(row, ("ACTIVE".to_string(), true));
    }
}
