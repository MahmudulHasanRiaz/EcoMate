//! Console-inbox DB leg (platform DB): the module's only DB work
//! is ensuring the system tenant row (Node console-inbox.drizzle
//! ensureSystemTenantRow, main 69d487c) — conversations live in
//! the tenant backend and are proxied. No secret column selected.
//! Operator name/email read for x-operator-* headers (Node
//! PlatformRequestUser carries them; Rust OperatorContext has
//! id+role only, so the row is the source).

use serde_json::Value;
use sqlx::PgConnection;

use super::dto;
use crate::error::ApiError;
use crate::rowjson::{fetch_json_one, new_id, wall_now};

/// Ensure outcome: tenant id, or conflict (slug owned by a
/// non-system tenant -> caller fails closed 409, Node parity).
pub enum Ensure {
    Ready(String),
    Conflict,
}

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Advisory-lock + read/create/reactivate in the caller's tx.
/// Healthy ensure writes nothing.
pub async fn ensure_system_tenant(
    conn: &mut PgConnection,
    owner_email: &str,
) -> Result<Ensure, ApiError> {
    let slug = dto::SYSTEM_TENANT_SLUG;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(format!("console-inbox:{slug}"))
        .execute(&mut *conn)
        .await
        .map_err(crate::rowjson::db_err)?;
    let existing = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id, 'isSystem', \"isSystem\", \
         'status', status::text) FROM \"Tenant\" WHERE slug = $1 LIMIT 1",
        &[some(slug)],
    )
    .await?;
    if let Some(row) = existing {
        if row["isSystem"].as_bool() != Some(true) {
            return Ok(Ensure::Conflict);
        }
        let id = row["id"].as_str().unwrap_or_default().to_string();
        if row["status"].as_str() != Some("ACTIVE") {
            sqlx::query(
                "UPDATE \"Tenant\" SET status = 'ACTIVE'::\"TenantStatus\", \
                 \"deletedAt\" = NULL, \"suspendedAt\" = NULL, \
                 \"updatedAt\" = $2::timestamp \
                 WHERE id::text = $1::text AND status <> 'ACTIVE'::\"TenantStatus\"",
            )
            .bind(&id)
            .bind(wall_now())
            .execute(&mut *conn)
            .await
            .map_err(crate::rowjson::db_err)?;
            tracing::warn!(tenant_id = %id, "system tenant restored to ACTIVE");
        }
        return Ok(Ensure::Ready(id));
    }
    let created = fetch_json_one(
        conn,
        "INSERT INTO \"Tenant\" (id, slug, name, status, \"isSystem\", \
         \"ownerEmail\", \"createdAt\", \"updatedAt\") VALUES \
         ($1::uuid, $2, $3, 'ACTIVE'::\"TenantStatus\", true, $4, \
          $5::timestamp, $5::timestamp) \
         ON CONFLICT (slug) DO NOTHING \
         RETURNING jsonb_build_object('id', id)",
        &[
            some(&new_id()),
            some(slug),
            some(dto::SYSTEM_TENANT_NAME),
            some(owner_email),
            some(&wall_now()),
        ],
    )
    .await?;
    if let Some(row) = created {
        let id = row["id"].as_str().unwrap_or_default().to_string();
        tracing::info!(tenant_id = %id, "created system tenant for console inbox");
        return Ok(Ensure::Ready(id));
    }
    // Raced creator outside the advisory lock: re-read winner.
    let winner = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', id, 'isSystem', \"isSystem\") \
         FROM \"Tenant\" WHERE slug = $1 LIMIT 1",
        &[some(slug)],
    )
    .await?;
    Ok(match winner {
        Some(row) if row["isSystem"].as_bool() == Some(true) => {
            Ensure::Ready(row["id"].as_str().unwrap_or_default().to_string())
        }
        _ => Ensure::Conflict,
    })
}

/// Operator display identity for proxy headers (name/email only).
pub async fn operator_identity(
    conn: &mut PgConnection,
    operator_id: &str,
) -> Result<Option<Value>, ApiError> {
    fetch_json_one(
        conn,
        "SELECT jsonb_build_object('name', name, 'email', email) \
         FROM \"PlatformUser\" WHERE id::text = $1::text LIMIT 1",
        &[some(operator_id)],
    )
    .await
}
