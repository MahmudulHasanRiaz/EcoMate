//! Marketing SQL only. Tables/columns from Node marketing module
//! (main 69d487c). Secret columns (accessTokenEnc/refreshTokenEnc)
//! NEVER selected into responses (sanitize strips). Money numeric
//! rendering via row_to_json — golden pass pins exact Decimal
//! shape (MARKETING-COVERAGE.md).

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "marketing query failed");
    ApiError(HttpError::internal())
}

/// Paged list, whitelisted table/fragment, binds $2.. after tenant $1.
#[allow(clippy::too_many_arguments)]
pub(super) async fn page(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: &str,
    extra_where: &str,
    order: &str,
    page: i64,
    per_page: i64,
    binds: &[Option<String>],
) -> Result<(Vec<Value>, i64), ApiError> {
    let offset = (page - 1) * per_page;
    let sql = format!(
        r#"SELECT row_to_json(t) AS j, count(*) OVER () AS total
           FROM "{table}" t WHERE t.tenant_id = $1::uuid {extra_where}
           ORDER BY {order} LIMIT {per_page} OFFSET {offset}"#
    );
    let mut q =
        sqlx::query_as::<_, (Value, i64)>(sqlx::AssertSqlSafe(sql.as_str())).bind(tenant_id);
    for b in binds {
        q = q.bind(b.as_deref());
    }
    let rows = q.fetch_all(conn).await.map_err(db_err)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    Ok((rows.into_iter().map(|r| r.0).collect(), total))
}

/// One tenant-scoped row by id.
pub(super) async fn one(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: &str,
    id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        // Entity ids are TEXT in DDL (only tenant_id is uuid):
        // `t.id = $2` with a Uuid bind is text=uuid -> 500.
        // ::text comparison works for text and uuid columns alike.
        r#"SELECT row_to_json(t) AS j FROM "{table}" t
           WHERE t.tenant_id = $1::uuid AND t.id::text = $2"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id.to_string())
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// Whitelisted statement with ($1 tenant, $2 id as TEXT — callers
/// compare `id::text = $2`); rows affected.
pub(super) async fn exec(
    conn: &mut PgConnection,
    sql: &str,
    tenant_id: Uuid,
    id: Uuid,
) -> Result<u64, ApiError> {
    let r = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(tenant_id)
        .bind(id.to_string())
        .execute(conn)
        .await
        .map_err(db_err)?;
    Ok(r.rows_affected())
}

/// MarketingAuditLog insert (actor unknown in this lane: NULL).
pub(super) async fn audit(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    action: &str,
    entity_type: &str,
    entity_id: Uuid,
    metadata: Value,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"INSERT INTO "MarketingAuditLog"
           (id, tenant_id, action, "entityType", "entityId", "actorId", metadata, "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, NULL, $5, now(), now())"#,
    )
    .bind(tenant_id)
    .bind(action)
    .bind(entity_type)
    .bind(entity_id.to_string())
    .bind(metadata)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// Node sanitize: drop encrypted token fields.
pub(super) fn sanitize(mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        o.remove("accessTokenEnc");
        o.remove("refreshTokenEnc");
    }
    v
}
