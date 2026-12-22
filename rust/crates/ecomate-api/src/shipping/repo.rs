//! Shipping SQL (Node shipping-drizzle.repository.ts, main 69d487c).
//! Amount DECIMAL(10,2): trim_scale ::text = Prisma.Decimal JSON.
//! Bridge notify (notifyBridgeConfigChanged) not ported: no seam in
//! tenant-api state; named in coverage doc.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "shipping query failed");
    ApiError(HttpError::internal())
}

pub(super) const OPTION_JSON: &str = r#"jsonb_build_object(
 'tenantId',o.tenant_id,'id',o.id,'name',o.name,
 'amount',trim_scale(o.amount)::text,'isActive',o."isActive",
 'sortOrder',o."sortOrder",
 'createdAt',to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(o."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) const ZONE_JSON: &str = r#"jsonb_build_object(
 'tenantId',z.tenant_id,'id',z.id,'label',z.label,'type',z.type,
 'amount',CASE WHEN z.amount IS NULL THEN NULL ELSE trim_scale(z.amount)::text END,
 'districts',z.districts,'isActive',z."isActive",
 'createdAt',to_char(z."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(z."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) async fn option_one(
    conn: &mut PgConnection,
    t: Uuid,
    id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {OPTION_JSON} AS j FROM "ShippingOption" o
           WHERE o.tenant_id=$1::uuid AND o.id=$2"#
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

/// District-overlap probe, Node message verbatim.
pub(super) async fn check_overlap(
    conn: &mut PgConnection,
    t: Uuid,
    districts: &[String],
    exclude: Option<Uuid>,
) -> Result<(), ApiError> {
    if districts.is_empty() {
        return Ok(());
    }
    let rows: Vec<(Uuid, Option<String>, Value)> = sqlx::query_as(
        r#"SELECT z.id, z.label, z.districts FROM "ShippingZoneGroup" z
           WHERE z.tenant_id=$1::uuid AND ($2::uuid IS NULL OR z.id <> $2)"#,
    )
    .bind(t)
    .bind(exclude)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (id, label, existing) in rows {
        let have: Vec<String> = serde_json::from_value(existing).unwrap_or_default();
        let overlap: Vec<&String> = districts.iter().filter(|d| have.contains(d)).collect();
        if !overlap.is_empty() {
            let joined = overlap
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let name = label
                .filter(|l| !l.is_empty())
                .unwrap_or_else(|| id.to_string());
            return Err(ApiError::conflict(format!(
                "Districts [{joined}] already assigned to zone \"{name}\""
            )));
        }
    }
    Ok(())
}
