//! User profile SQL (Node users-drizzle.repository.ts reads;
//! table "User" = UserProfile @@map). No password/role columns:
//! role lives in central org membership (handlers resolve it).
//! status enum ::text, moduleAccess text[] passthrough,
//! TIMESTAMP(3) via AT TIME ZONE 'UTC'.
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "users query failed");
    ApiError(HttpError::internal())
}
/// Public profile shape (betterAuthUserId selected separately,
/// stripped before response exactly as Node service does).
pub(super) const PROFILE_JSON: &str = r#"jsonb_build_object(
 'id',id,'firstName',"firstName",'lastName',"lastName",'username',username,
 'email',email,'phoneNumber',"phoneNumber",'status',status::text,
 'moduleAccess',COALESCE(to_jsonb("moduleAccess"),'[]'::jsonb),
 'createdAt',("createdAt" AT TIME ZONE 'UTC'),'updatedAt',("updatedAt" AT TIME ZONE 'UTC'))"#;
pub(super) fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
/// Sort whitelist (Node ALLOWED_SORT_FIELDS; unknown/`role`
/// falls back to createdAt).
pub(super) fn sort_column(sort: Option<&str>) -> &'static str {
    match sort {
        Some("updatedAt") => r#""updatedAt""#,
        Some("firstName") => r#""firstName""#,
        Some("lastName") => r#""lastName""#,
        Some("email") => "email",
        Some("username") => "username",
        Some("status") => "status",
        _ => r#""createdAt""#,
    }
}
pub(super) async fn profile_by(
    conn: &mut PgConnection,
    t: Uuid,
    column: &str,
    value: &str,
) -> Result<Option<(Value, Option<String>)>, ApiError> {
    // column is a fixed internal literal ('id' | 'email').
    let sql = format!(
        r#"SELECT {PROFILE_JSON} AS j,"betterAuthUserId" FROM "User" WHERE tenant_id=$1 AND {column}=$2 LIMIT 1"#
    );
    let r: Option<(Value, Option<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(value)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(r)
}
pub(super) fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total":total,"page":page,"perPage":per,"totalPages":(total+per-1)/per})
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sort_fallback() {
        assert_eq!(sort_column(Some("role")), r#""createdAt""#);
        assert_eq!(sort_column(Some("email")), "email");
        assert_eq!(escape_like("a%b_c\\d"), "a\\%b\\_c\\\\d");
    }
}
