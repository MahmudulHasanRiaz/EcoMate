//! Store-location SQL (Node store-locations-drizzle.repository.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "store-locations query failed");
    ApiError(HttpError::internal())
}

pub(super) const LOC_JSON: &str = r#"jsonb_build_object(
 'tenantId',s.tenant_id,'id',s.id,'name',s.name,'type',s.type,
 'address',s.address,'city',s.city,'district',s.district,'phone',s.phone,
 'email',s.email,'hours',s.hours,'mapUrl',s."mapUrl",'socials',s.socials,
 'photo',s.photo,'comingSoon',s."comingSoon",
 'openingDate',CASE WHEN s."openingDate" IS NULL THEN NULL
   ELSE to_char(s."openingDate",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
 'isActive',s."isActive",'sortOrder',s."sortOrder",
 'createdAt',to_char(s."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(s."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) async fn list(
    conn: &mut PgConnection,
    t: Uuid,
    active_only: bool,
) -> Result<Vec<Value>, ApiError> {
    // Node orders: public sortOrder/createdAt ASC; admin sortOrder/
    // createdAt DESC. id ASC tiebreaker both.
    let dir = if active_only { "ASC" } else { "DESC" };
    let sql = format!(
        r#"SELECT {LOC_JSON} AS j FROM "StoreLocation" s
           WHERE s.tenant_id=$1::uuid AND (NOT $2 OR s."isActive"=true)
           ORDER BY s."sortOrder" ASC, s."createdAt" {dir}, s.id ASC"#
    );
    let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(active_only)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.into_iter().map(|x| x.0).collect())
}

pub(super) async fn one(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    active_only: bool,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {LOC_JSON} AS j FROM "StoreLocation" s
           WHERE s.tenant_id=$1::uuid AND s.id=$2
             AND (NOT $3 OR s."isActive"=true) LIMIT 1"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(active_only)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
