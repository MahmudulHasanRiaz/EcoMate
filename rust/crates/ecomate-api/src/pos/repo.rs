//! POS SQL helpers; tenant_id=$1::uuid + RLS GUC.
use super::dto::ApiError;
use crate::tenant_middleware::TenantContext;
use axum::extract::Extension;
use ecomate_db::{AccessMode, TxOptions};
use serde_json::{Value, json};
use uuid::Uuid;
pub fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
pub fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
pub fn rw() -> TxOptions {
    TxOptions::default()
}
pub fn jrow(a: &str) -> String {
    format!("((to_jsonb({a})-'tenant_id')||jsonb_build_object('tenantId',{a}.tenant_id::text))")
}
pub fn db_err(e: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("23505") => return ApiError::bad("Unique constraint failed"),
            Some("23503") => return ApiError::bad("Foreign key constraint failed"),
            _ => {}
        }
    }
    tracing::warn!(error=%e,"pos db error");
    ApiError(ecomate_core::error::HttpError::internal())
}
pub fn new_id() -> String {
    Uuid::new_v4().to_string()
}
pub fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total":total,"page":page,"perPage":per,"totalPages":if per>0{(total+per-1)/per}else{0}})
}
pub fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
/// Session showroom or Node BadRequest.
pub async fn session_showroom(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    session_id: &str,
) -> Result<String, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT \"showroomId\" FROM \"PosSession\" WHERE tenant_id=$1::uuid AND id=$2",
    )
    .bind(t)
    .bind(session_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    row.map(|r| r.0)
        .ok_or_else(|| ApiError::bad("POS session not found"))
}
