//! External-stores SQL legs (platform DB, audit-mandatory tx
//! via state.system_*): Node external-stores.drizzle.ts shapes.
//! Resolve selects ONLY tenantId/status (no identity oracle);
//! claim is ON CONFLICT DO NOTHING + same-tx idempotent re-read;
//! fingerprint never logged.

use serde_json::Value;
use sqlx::PgConnection;

use super::dto::{ClaimInput, SyncInput};
use crate::error::ApiError;
use crate::rowjson::{date_expr, fetch_json_one};
use ecomate_core::error::HttpError;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

fn not_found() -> ApiError {
    ApiError(HttpError::not_found(super::dto::BINDING_NOT_FOUND))
}

/// Full binding row shape (Node BINDING_COLUMNS); ids ::text.
fn binding_obj() -> String {
    format!(
        "jsonb_build_object('storeId', \"storeId\"::text, \
         'tenantId', \"tenantId\"::text, 'provider', provider, \
         'providerStoreId', \"providerStoreId\", \
         'domainNormalised', \"domainNormalised\", \
         'identityFingerprint', \"identityFingerprint\", \
         'status', status, 'lastSyncAt', {}, 'lastError', \"lastError\", \
         'createdAt', {}, 'updatedAt', {})",
        date_expr("\"lastSyncAt\""),
        date_expr("\"createdAt\""),
        date_expr("\"updatedAt\"")
    )
}

const RESOLVE_OBJ: &str = "jsonb_build_object('tenantId', \"tenantId\"::text, 'status', status)";

pub async fn resolve_by_store_id(
    conn: &mut PgConnection,
    store_id: &str,
) -> Result<Value, ApiError> {
    // Malformed id = generic 404, never a cast error/oracle.
    if uuid::Uuid::parse_str(store_id).is_err() {
        return Err(not_found());
    }
    let sql = format!(
        "SELECT {RESOLVE_OBJ} FROM \"TenantExternalStoreBinding\" \
         WHERE \"storeId\"::text = $1::text LIMIT 1"
    );
    fetch_json_one(conn, &sql, &[some(store_id)])
        .await?
        .ok_or_else(not_found)
}

pub async fn resolve_by_provider_domain(
    conn: &mut PgConnection,
    provider: &str,
    domain_normalised: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT {RESOLVE_OBJ} FROM \"TenantExternalStoreBinding\" \
         WHERE provider = $1::\"StoreProvider\" AND \"domainNormalised\" = $2 \
         LIMIT 1"
    );
    fetch_json_one(conn, &sql, &[some(provider), some(domain_normalised)])
        .await?
        .ok_or_else(not_found)
}

/// Claim (Node claim): tenant must exist, insert ON CONFLICT DO
/// NOTHING, idempotent same-tenant/same-fingerprint PENDING
/// retry returns the row, any other collision generic 409.
pub async fn claim(conn: &mut PgConnection, input: &ClaimInput) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id::text) FROM \"Tenant\" \
         WHERE id::text = $1::text LIMIT 1",
        &[some(&input.tenant_id)],
    )
    .await?;
    if tenant.is_none() {
        return Err(ApiError(HttpError::not_found("Tenant not found")));
    }
    let insert = format!(
        "INSERT INTO \"TenantExternalStoreBinding\" (\"storeId\", \"tenantId\", \
         provider, \"providerStoreId\", \"domainNormalised\", \
         \"identityFingerprint\", status, \"createdAt\", \"updatedAt\") \
         VALUES ($1::uuid, $2::uuid, $3::\"StoreProvider\", $4, $5, $6, \
         'PENDING'::\"BindingStatus\", now(), now()) \
         ON CONFLICT DO NOTHING RETURNING {}",
        binding_obj()
    );
    let binds: Vec<Option<String>> = vec![
        some(&input.store_id),
        some(&input.tenant_id),
        some(&input.provider),
        input.provider_store_id.clone(),
        input.domain_normalised.clone(),
        some(&input.identity_fingerprint),
    ];
    if let Some(row) = fetch_json_one(conn, &insert, &binds).await? {
        return Ok(row);
    }
    let existing_sql = format!(
        "SELECT {} FROM \"TenantExternalStoreBinding\" \
         WHERE \"storeId\"::text = $1::text LIMIT 1",
        binding_obj()
    );
    let existing = fetch_json_one(conn, &existing_sql, &[some(&input.store_id)]).await?;
    match existing {
        Some(row)
            if row["tenantId"].as_str() == Some(input.tenant_id.as_str())
                && row["identityFingerprint"].as_str()
                    == Some(input.identity_fingerprint.as_str())
                && row["status"].as_str() == Some("PENDING") =>
        {
            Ok(row)
        }
        _ => Err(ApiError(HttpError::conflict(
            super::dto::STORE_ALREADY_BOUND,
        ))),
    }
}

/// Release a PENDING binding only (Node release).
pub async fn release(conn: &mut PgConnection, store_id: &str) -> Result<Value, ApiError> {
    let row = fetch_json_one(
        conn,
        "DELETE FROM \"TenantExternalStoreBinding\" \
         WHERE \"storeId\"::text = $1::text AND status = 'PENDING'::\"BindingStatus\" \
         RETURNING jsonb_build_object('storeId', \"storeId\"::text, \
         'tenantId', \"tenantId\"::text)",
        &[some(store_id)],
    )
    .await?;
    if row.is_none() {
        return Err(not_found());
    }
    Ok(serde_json::json!({"released": true, "storeId": store_id}))
}

pub async fn update_status(
    conn: &mut PgConnection,
    store_id: &str,
    status: &str,
) -> Result<Value, ApiError> {
    let sql = format!(
        "UPDATE \"TenantExternalStoreBinding\" \
         SET status = $2::\"BindingStatus\", \"updatedAt\" = now() \
         WHERE \"storeId\"::text = $1::text RETURNING {}",
        binding_obj()
    );
    fetch_json_one(conn, &sql, &[some(store_id), some(status)])
        .await?
        .ok_or_else(not_found)
}

/// Sync-health report: lastError omitted = untouched, explicit
/// null = cleared (Node syncReportBindingRow CASE).
pub async fn sync_report(
    conn: &mut PgConnection,
    store_id: &str,
    input: &SyncInput,
) -> Result<Value, ApiError> {
    let sql = format!(
        "UPDATE \"TenantExternalStoreBinding\" SET \
         \"lastSyncAt\" = $2::timestamp, \
         \"lastError\" = CASE WHEN $4::boolean THEN $3 ELSE \"lastError\" END, \
         \"updatedAt\" = now() WHERE \"storeId\"::text = $1::text \
         RETURNING jsonb_build_object('storeId', \"storeId\"::text, \
         'lastSyncAt', {}, 'lastError', \"lastError\")",
        date_expr("\"lastSyncAt\"")
    );
    let binds: Vec<Option<String>> = vec![
        some(store_id),
        some(&input.last_sync_at),
        input.last_error.clone().flatten(),
        some(if input.last_error.is_some() {
            "true"
        } else {
            "false"
        }),
    ];
    fetch_json_one(conn, &sql, &binds)
        .await?
        .ok_or_else(not_found)
}
