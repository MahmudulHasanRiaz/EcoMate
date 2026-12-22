//! Security-dashboard SQL (Node security-dashboard-drizzle.repository.ts).
//! Timestamps TIMESTAMPTZ: to_char UTC = JS Date.toISOString shape.
use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "security-dashboard query failed");
    ApiError(HttpError::internal())
}

pub(super) const TS: &str =
    r#"to_char("timestamp" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#;
