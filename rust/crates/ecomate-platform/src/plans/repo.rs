//! Plans SQL (Node plans.drizzle.ts: list/detail + versions batch).
//! Platform id/FK columns are TEXT: Uuid params (kept for
//! validation) bind as strings, never as uuid.

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "plans query failed");
    ApiError(HttpError::internal())
}

pub(super) const VERSIONS_JSON: &str = r#"COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id', pv.id, 'planId', pv."planId", 'version', pv.version,
    'price', pv.price::text, 'currency', pv.currency,
    'interval', pv.interval::text, 'intervalDays', pv."intervalDays",
    'trialDays', pv."trialDays", 'features', pv.features,
    'limits', pv.limits, 'pricing', pv.pricing,
    'graceDays', pv."graceDays", 'isDefault', pv."isDefault",
    'effectiveFrom', to_char(pv."effectiveFrom" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'archivedAt', to_char(pv."archivedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(pv."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(pv."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'archived', pv."archivedAt" IS NOT NULL,
    'activeTenantCount', (SELECT count(DISTINCT t.id) FROM "Tenant" t
       LEFT JOIN "Subscription" s ON s."tenantId"::text = t.id::text
       WHERE COALESCE(s."planVersionId", t."planVersionId")::text = pv.id::text
         AND COALESCE(t."isSystem", false) = false
         AND t.status::text NOT IN ('DELETED', 'CANCELLED', 'CANCELED')))
    ORDER BY pv.version DESC, pv.id DESC)
  FROM "PlanVersion" pv WHERE pv."planId"::text = p.id::text), '[]'::jsonb)"#;

fn plan_sql(where_clause: &str) -> String {
    format!(
        r#"SELECT jsonb_build_object(
             'id', p.id, 'slug', p.slug, 'name', p.name,
             'description', p.description, 'isActive', p."isActive",
             'isPublic', p."isPublic", 'isFree', p."isFree",
             'sortOrder', p."sortOrder", 'badge', p.badge,
             'createdAt', to_char(p."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'updatedAt', to_char(p."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'archived', NOT p."isActive",
             'activeTenantCount', (SELECT count(DISTINCT t.id) FROM "Tenant" t
                LEFT JOIN "Subscription" s ON s."tenantId"::text = t.id::text
                JOIN "PlanVersion" pv2
                  ON pv2.id::text = COALESCE(s."planVersionId", t."planVersionId")::text
                WHERE pv2."planId"::text = p.id::text
                  AND COALESCE(t."isSystem", false) = false
                  AND t.status::text NOT IN ('DELETED', 'CANCELLED', 'CANCELED')),
             'versions', {versions}) AS j
           FROM "Plan" p {where_clause}"#,
        versions = VERSIONS_JSON
    )
}

/// All plans + versions, Node order sortOrder/createdAt/id.
pub async fn list_plans(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let sql = plan_sql(r#"ORDER BY p."sortOrder" ASC, p."createdAt" ASC, p.id ASC"#);
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .fetch_all(conn)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

/// Single plan + versions.
pub async fn detail_plan(conn: &mut PgConnection, id: Uuid) -> Result<Option<Value>, ApiError> {
    let sql = plan_sql("WHERE p.id = $1 LIMIT 1");
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}
