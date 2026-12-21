//! Subscriptions SQL: tenant + planVersion{plan} includes, search
//! over tenant name/slug + plan name (Node parity).

use serde_json::Value;
use sqlx::PgConnection;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "subscriptions query failed");
    ApiError(HttpError::internal())
}

/// List page + total.
pub async fn list_subscriptions(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    status: Option<&str>,
    search_pattern: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    let sql = r#"SELECT jsonb_build_object(
        'id', s.id, 'tenantId', s."tenantId",
        'planVersionId', s."planVersionId", 'status', s.status,
        'trialEndsAt', to_char(s."trialEndsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'currentPeriodStart', to_char(s."currentPeriodStart" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'currentPeriodEnd', to_char(s."currentPeriodEnd" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'createdAt', to_char(s."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', to_char(s."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'tenant', jsonb_build_object('id', t.id, 'name', t.name,
                    'slug', t.slug, 'status', t.status),
        'planVersion', jsonb_build_object(
                    'id', pv.id, 'version', pv.version,
                    'price', pv.price::text, 'currency', pv.currency,
                    'plan', jsonb_build_object('id', pl.id, 'name', pl.name,
                              'slug', pl.slug))) AS j,
      count(*) OVER () AS total
      FROM "Subscription" s
      JOIN "Tenant" t ON t.id = s."tenantId"
      LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId"
      LEFT JOIN "Plan" pl ON pl.id = pv."planId"
      WHERE ($1::text IS NULL OR s.status = $1)
        AND ($2::text IS NULL OR t.name ILIKE $2 ESCAPE '\'
             OR t.slug ILIKE $2 ESCAPE '\' OR pl.name ILIKE $2 ESCAPE '\')
      ORDER BY s."createdAt" DESC, s.id DESC
      LIMIT $3 OFFSET $4"#;
    let rows: Vec<(Value, i64)> = sqlx::query_as(sql)
        .bind(status)
        .bind(search_pattern)
        .bind(limit)
        .bind((page - 1) * limit)
        .fetch_all(conn)
        .await
        .map_err(db_err)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}
