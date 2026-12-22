//! Tenant-auth SQL. "User" = UserProfile @@map; TIMESTAMP(3)
//! wall-clock UTC rendered ...Z like departments.
use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "tenant_auth query failed");
    ApiError(HttpError::internal())
}

/// AuthService.me / updateProfile select (no moduleAccess).
pub(super) const PROFILE_JSON: &str = r#"jsonb_build_object(
 'id',u.id,'firstName',u."firstName",'lastName',u."lastName",
 'username',u.username,'email',u.email,'phoneNumber',u."phoneNumber",
 'status',u.status::text,
 'createdAt',to_char(u."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(u."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;
