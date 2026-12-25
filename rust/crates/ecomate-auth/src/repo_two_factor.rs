//! twoFactor + verification-consume SQL legs. Split from repo.rs
//! (600-line module rule); re-exported as `repo::*`.

use sqlx::PgPool;
use time::OffsetDateTime;

use super::repo::VerificationRow;

const TWO_FACTOR_COLS: &str = "id, secret, \"backupCodes\", \"userId\", verified, \
    \"failedVerificationCount\", \"lockedUntil\"::timestamptz AS \"lockedUntil\"";

/// twoFactor row for a user.
pub async fn two_factor_by_user(
    pool: &PgPool,
    user_id: &str,
) -> sqlx::Result<Option<crate::model::TwoFactorRow>> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {TWO_FACTOR_COLS} FROM \"twoFactor\" WHERE \"userId\" = $1 LIMIT 1"
    )))
    .bind(user_id)
    .fetch_optional(pool)
    .await
}

/// Insert a twoFactor row (enable, verified=false).
pub async fn insert_two_factor(
    pool: &PgPool,
    id: &str,
    secret_enc: &str,
    backup_codes_enc: &str,
    user_id: &str,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO \"twoFactor\" (id, secret, \"backupCodes\", \"userId\", verified, \
         \"failedVerificationCount\") VALUES ($1,$2,$3,$4,false,0)",
    )
    .bind(id)
    .bind(secret_enc)
    .bind(backup_codes_enc)
    .bind(user_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Replace secret/backupCodes on an unverified row (re-enable).
pub async fn update_two_factor_secret(
    pool: &PgPool,
    id: &str,
    secret_enc: &str,
    backup_codes_enc: &str,
) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE \"twoFactor\" SET secret = $1, \"backupCodes\" = $2, verified = false WHERE id = $3",
    )
    .bind(secret_enc)
    .bind(backup_codes_enc)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Mark twoFactor row verified (first successful verify-totp).
pub async fn set_two_factor_verified(pool: &PgPool, id: &str) -> sqlx::Result<()> {
    sqlx::query("UPDATE \"twoFactor\" SET verified = true WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Replace backup codes (generate-backup-codes).
pub async fn update_backup_codes(
    pool: &PgPool,
    id: &str,
    backup_codes_enc: &str,
) -> sqlx::Result<()> {
    sqlx::query("UPDATE \"twoFactor\" SET \"backupCodes\" = $1 WHERE id = $2")
        .bind(backup_codes_enc)
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Compare-and-swap backup codes (single-use under concurrency);
/// false = another request consumed first (BA 409).
pub async fn cas_backup_codes(
    pool: &PgPool,
    id: &str,
    expected_enc: &str,
    new_enc: &str,
) -> sqlx::Result<bool> {
    let r = sqlx::query(
        "UPDATE \"twoFactor\" SET \"backupCodes\" = $1 WHERE id = $2 AND \"backupCodes\" = $3",
    )
    .bind(new_enc)
    .bind(id)
    .bind(expected_enc)
    .execute(pool)
    .await?;
    Ok(r.rows_affected() == 1)
}

/// Delete twoFactor rows for a user (disable).
pub async fn delete_two_factor(pool: &PgPool, user_id: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM \"twoFactor\" WHERE \"userId\" = $1")
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Atomically increment failedVerificationCount, returning the new
/// count (account lockout; unguarded like BA incrementOne).
pub async fn increment_two_factor_failures(pool: &PgPool, id: &str) -> sqlx::Result<i32> {
    let row: (Option<i32>,) = sqlx::query_as(
        "UPDATE \"twoFactor\" SET \"failedVerificationCount\" = \
         COALESCE(\"failedVerificationCount\", 0) + 1 WHERE id = $1 \
         RETURNING \"failedVerificationCount\"",
    )
    .bind(id)
    .fetch_one(pool)
    .await?;
    Ok(row.0.unwrap_or(0))
}

/// Set lockedUntil when the failure budget is spent (guarded).
pub async fn lock_two_factor(
    pool: &PgPool,
    id: &str,
    max_failed: i32,
    until: OffsetDateTime,
) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE \"twoFactor\" SET \"lockedUntil\" = $1 WHERE id = $2 \
         AND \"failedVerificationCount\" >= $3",
    )
    .bind(until)
    .bind(id)
    .bind(max_failed)
    .execute(pool)
    .await?;
    Ok(())
}

/// Clear failure budget + lock (success, or expired lock lazily).
pub async fn reset_two_factor_failures(pool: &PgPool, id: &str) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE \"twoFactor\" SET \"failedVerificationCount\" = 0, \"lockedUntil\" = NULL \
         WHERE id = $1",
    )
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Atomically consume the latest verification row for an identifier
/// (BA consumeVerificationValue): delete-returning, single winner.
pub async fn consume_verification(
    pool: &PgPool,
    identifier: &str,
) -> sqlx::Result<Option<VerificationRow>> {
    sqlx::query_as(
        "DELETE FROM verification WHERE id = (\
           SELECT id FROM verification WHERE identifier = $1 \
           ORDER BY \"createdAt\" DESC LIMIT 1) \
         RETURNING id, identifier, value, \"expiresAt\"::timestamptz AS \"expiresAt\", \
         \"createdAt\"::timestamptz AS \"createdAt\"",
    )
    .bind(identifier)
    .fetch_optional(pool)
    .await
}
