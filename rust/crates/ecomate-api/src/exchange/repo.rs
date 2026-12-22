//! Exchange SQL (Node exchange-drizzle.repository.ts reads;
//! findById full-row include via jrow shape like hr module).
use super::dto::ApiError;
use ecomate_core::error::HttpError;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "exchange query failed");
    ApiError(HttpError::internal())
}

/// Full row json: tenant_id -> tenantId, rest verbatim
/// (numeric money becomes JSON number; Node Decimal string —
/// named gap, same as hr jrow precedent).
pub(super) fn jrow(a: &str) -> String {
    format!("((to_jsonb({a})-'tenant_id')||jsonb_build_object('tenantId',{a}.tenant_id::text))")
}
