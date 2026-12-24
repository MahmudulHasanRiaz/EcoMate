//! Tenants SQL (Node tenants.drizzle.ts shapes, main 69d487c).
//! verificationToken NEVER selected; key emitted null (shape parity).
//! Dates: timestamp(3) wall=UTC, formatted ISO-8601 Z millis.

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "tenants query failed");
    ApiError(HttpError::internal())
}

const DATE_FMT: &str = r#"to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#;

fn date(col: &str) -> String {
    DATE_FMT.replace("%s", col)
}

/// Tenant JSON object expression for alias `t`.
pub(super) fn tenant_json() -> String {
    format!(
        r#"jsonb_build_object(
          'id', t.id, 'slug', t.slug, 'name', t.name, 'status', t.status,
          'isSystem', t."isSystem", 'ownerEmail', t."ownerEmail",
          'ownerPhone', t."ownerPhone",
          'mediaRetentionDays', t."mediaRetentionDays",
          'planVersionId', t."planVersionId",
          'trialEndsAt', {trial}, 'currentPeriodStart', {cps},
          'currentPeriodEnd', {cpe}, 'graceEndsAt', {grace},
          'suspendedAt', {susp}, 'deletedAt', {del},
          'createdAt', {created}, 'updatedAt', {updated})"#,
        trial = date(r#"t."trialEndsAt""#),
        cps = date(r#"t."currentPeriodStart""#),
        cpe = date(r#"t."currentPeriodEnd""#),
        grace = date(r#"t."graceEndsAt""#),
        susp = date(r#"t."suspendedAt""#),
        del = date(r#"t."deletedAt""#),
        created = date(r#"t."createdAt""#),
        updated = date(r#"t."updatedAt""#),
    )
}

const DOMAINS_JSON: &str = r#"COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id', d.id, 'tenantId', d."tenantId", 'host', d.host, 'type', d.type,
    'baseDomain', d."baseDomain", 'isPrimary', d."isPrimary",
    'role', d.role, 'isApex', d."isApex",
    'makePrimaryOnVerify', d."makePrimaryOnVerify",
    'verificationToken', NULL, 'status', d.status,
    'tlsStatus', d."tlsStatus",
    'verifiedAt', to_char(d."verifiedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lastCheckedAt', to_char(d."lastCheckedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(d."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(d."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ORDER BY d."createdAt" ASC, d.id ASC)
  FROM "TenantDomain" d WHERE d."tenantId"::text = t.id::text), '[]'::jsonb)"#;

const PLAN_VERSION_JSON: &str = r#"(SELECT jsonb_build_object(
    'id', pv.id, 'planId', pv."planId", 'version', pv.version,
    'price', pv.price::text, 'currency', pv.currency,
    'interval', pv.interval, 'intervalDays', pv."intervalDays",
    'trialDays', pv."trialDays", 'features', COALESCE(to_jsonb(pv.features), '[]'::jsonb),
    'limits', pv.limits, 'pricing', pv.pricing,
    'graceDays', pv."graceDays", 'isDefault', pv."isDefault",
    'effectiveFrom', to_char(pv."effectiveFrom" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'archivedAt', to_char(pv."archivedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(pv."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(pv."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  FROM "PlanVersion" pv WHERE pv.id::text = t."planVersionId"::text)"#;

const SUBSCRIPTION_JSON: &str = r#"(SELECT jsonb_build_object(
    'id', s.id, 'tenantId', s."tenantId", 'planVersionId', s."planVersionId",
    'status', s.status,
    'trialEndsAt', to_char(s."trialEndsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'currentPeriodStart', to_char(s."currentPeriodStart" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'currentPeriodEnd', to_char(s."currentPeriodEnd" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(s."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(s."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  FROM "Subscription" s WHERE s."tenantId"::text = t.id::text LIMIT 1)"#;

/// List page + total. System tenant always excluded (Node parity).
pub async fn list_tenants(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    status: Option<&str>,
    search_pattern: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    let sql = format!(
        r#"SELECT {tenant} || jsonb_build_object(
             'domains', {domains}, 'planVersion', {pv},
             'subscription', {sub}) AS j,
           count(*) OVER () AS total
           FROM "Tenant" t
           WHERE t."isSystem" = false
             AND ($1::text IS NULL OR t.status = $1::"TenantStatus")
             AND ($2::text IS NULL OR t.name ILIKE $2 ESCAPE '\'
                  OR t.slug ILIKE $2 ESCAPE '\'
                  OR t."ownerEmail" ILIKE $2 ESCAPE '\')
           ORDER BY t."createdAt" DESC, t.id DESC
           LIMIT $3 OFFSET $4"#,
        tenant = tenant_json(),
        domains = DOMAINS_JSON,
        pv = PLAN_VERSION_JSON,
        sub = SUBSCRIPTION_JSON,
    );
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(status)
        .bind(search_pattern)
        .bind(limit)
        .bind((page - 1) * limit)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    // Empty page: Node still returns real total via separate count.
    let total = if rows.is_empty() {
        let count_sql = r#"SELECT count(*) FROM "Tenant" t
           WHERE t."isSystem" = false
             AND ($1::text IS NULL OR t.status = $1::"TenantStatus")
             AND ($2::text IS NULL OR t.name ILIKE $2 ESCAPE '\'
                  OR t.slug ILIKE $2 ESCAPE '\'
                  OR t."ownerEmail" ILIKE $2 ESCAPE '\')"#;
        let (c,): (i64,) = sqlx::query_as(count_sql)
            .bind(status)
            .bind(search_pattern)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        c
    } else {
        total
    };
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

/// Status counts for summary (all tenants incl. system? Node
/// tenantStatusCounts — grouped over Tenant; verify at golden pass).
pub async fn status_counts(conn: &mut PgConnection) -> Result<Vec<(String, i64)>, ApiError> {
    sqlx::query_as(
        r#"SELECT status::text, count(*) FROM "Tenant"
           WHERE "isSystem" = false GROUP BY status"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Detail with domains/planVersion/subscription + invoice/payment
/// counts. Invoice/provisioning/binding includes: next slice
/// (labelled in coverage doc), counts already exact.
pub async fn detail_tenant(conn: &mut PgConnection, id: Uuid) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {tenant} || jsonb_build_object(
             'domains', {domains}, 'planVersion', {pv},
             'subscription', {sub},
             '_count', jsonb_build_object(
               'invoices', (SELECT count(*) FROM "Invoice" WHERE "tenantId"::text = t.id::text),
               'payments', (SELECT count(*) FROM "Payment" WHERE "tenantId"::text = t.id::text))) AS j
           FROM "Tenant" t WHERE t.id = $1 LIMIT 1"#,
        tenant = tenant_json(),
        domains = DOMAINS_JSON,
        pv = PLAN_VERSION_JSON,
        sub = SUBSCRIPTION_JSON,
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Stored PlatformSetting value (JSON; string rows parsed, Node
/// settings readStored). Null when absent. Caller names the key;
/// secret-bearing keys are never read through here.
pub async fn setting_value(conn: &mut PgConnection, key: &str) -> Result<Value, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(match row {
        Some((Value::String(text),)) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
        Some((v,)) => v,
        None => Value::Null,
    })
}
