//! Courier SQL only. Tables from Node courier-manager module
//! (main 69d487c). Secret columns never selected into list reads;
//! reveal is its own guarded leg. Verify DDL at golden pass.

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use ecomate_core::error::HttpError;

/// Node SECRET_FIELDS (controller) — masked in list reads.
pub(super) const SECRET_FIELDS: [&str; 11] = [
    "apiKey",
    "secretKey",
    "username",
    "password",
    "clientId",
    "clientSecret",
    "clientContext",
    "storeId",
    "shopId",
    "webhookSecret",
    "pathaoIntegrationSecret",
];

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "courier query failed");
    ApiError(HttpError::internal())
}

/// Rename tenant_id, strip encrypted blobs.
pub(super) fn sanitize(mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        for k in [
            "credentialsEnc",
            "apiKeyEnc",
            "secretKeyEnc",
            "webhookSecretEnc",
        ] {
            o.remove(k);
        }
        if let Some(t) = o.remove("tenant_id") {
            o.insert("tenantId".into(), t);
        }
    }
    v
}

/// One tenant-scoped row by id (whitelisted table).
pub(super) async fn one(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    table: &str,
    id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT row_to_json(t) AS j FROM "{table}" t
           WHERE t.tenant_id = $1::uuid AND t.id = $2"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| sanitize(r.0)))
}

/// Required credential fields per courier on account create
/// (mirrors admin courier-connection-state REQUIRED map).
pub(super) fn required_fields(courier: &str) -> &'static [&'static str] {
    match courier {
        "steadfast" => &["apiKey", "secretKey"],
        "pathao" => &["clientId", "clientSecret", "username", "password"],
        "redx" => &["apiKey"],
        "carrybee" => &["clientId", "clientSecret"],
        _ => &[],
    }
}

/// Account-default Store/Shop ID field per courier. Steadfast has
/// no Store/Shop ID concept at all.
pub(super) fn store_shop_field(courier: &str) -> Option<&'static str> {
    match courier {
        "pathao" | "carrybee" => Some("storeId"),
        "redx" => Some("shopId"),
        _ => None,
    }
}
