//! Security SQL: BlockSettings singleton + BlockedIp/BlockedPhone
//! live checks (blocked-entries-drizzle findLive*) + auto-block
//! counts (security-drizzle getAutoBlockStats). tenant_id=$1::uuid
//! everywhere; expiry compared wall-clock UTC as Node wallParam.
use super::dto::{ApiError, deep_merge};
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "security query failed");
    ApiError(HttpError::internal())
}

/// Node BlockSettingsService DEFAULT_SETTINGS (blockMessages is
/// what getBlockInfo reads; the full object is what a missing-row
/// create persists, so it is kept whole).
pub(super) fn default_settings() -> Value {
    json!({
        "phoneOrderRestriction": {
            "maxOrders": 3, "timeWindowMinutes": 60,
            "blockDurationMinutes": 1440,
        },
        "ipOrderRestriction": {
            "maxOrders": 10, "timeWindowMinutes": 60,
            "blockDurationMinutes": 1440,
        },
        "autoBlock": {
            "failedLoginThreshold": 5, "failedLoginWindowMinutes": 10,
            "autoFullBlockIp": true, "autoOrderBlockIp": true,
            "autoOrderBlockPhone": true,
        },
        "wordpressCompanion": {
            "orderRestriction": {
                "enabled": false, "mode": "global", "maxOrders": 1,
                "timeWindowMinutes": 1440, "message": "",
                "supportPhone": "",
            },
            "incompleteCapture": {"enabled": true},
            "phoneValidation": {"enabled": true},
            "codCeiling": {"enabled": false, "maxAmount": 0},
        },
        "blockMessages": {
            "orderBlockPhone": {
                "title": "Order Blocked",
                "message": "Your phone number has been temporarily blocked. Please contact support for assistance.",
                "ctaLabel": "Call Support",
                "ctaAction": "tel:01700000000",
            },
            "orderBlockIp": {
                "title": "Order Restricted",
                "message": "Orders from your IP address are temporarily restricted.",
                "ctaLabel": "Need Help?",
                "ctaAction": "tel:01700000000",
            },
            "fullBlockIp": {
                "title": "Access Denied",
                "message": "Your IP address has been blocked. Please contact support.",
                "ctaLabel": "Contact Support",
                "ctaAction": "tel:01700000000",
            },
        },
    })
}

/// Node getSettings(): singleton row merged over defaults; a
/// missing row is created with defaults first (insert-only,
/// concurrent creator wins and is re-read).
pub(super) async fn get_settings(conn: &mut PgConnection, t: Uuid) -> Result<Value, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT bs.data FROM "BlockSettings" bs
           WHERE bs.tenant_id=$1::uuid AND bs.id='singleton' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((data,)) = row {
        return Ok(deep_merge(default_settings(), &data));
    }
    let defaults = default_settings();
    let inserted: Option<(Value,)> = sqlx::query_as(
        r#"INSERT INTO "BlockSettings" AS bs (tenant_id, id, data)
           VALUES ($1::uuid, 'singleton', $2::jsonb)
           ON CONFLICT (tenant_id, id) DO NOTHING
           RETURNING bs.data"#,
    )
    .bind(t)
    .bind(&defaults)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let data = match inserted {
        Some((data,)) => data,
        None => {
            let row: (Value,) = sqlx::query_as(
                r#"SELECT bs.data FROM "BlockSettings" bs
                   WHERE bs.tenant_id=$1::uuid AND bs.id='singleton'
                   LIMIT 1"#,
            )
            .bind(t)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
            row.0
        }
    };
    Ok(deep_merge(default_settings(), &data))
}

/// Node findLiveBlockedIp: active, not whitelisted, blockType,
/// unexpired (expiresAt wall UTC > now).
pub(super) async fn live_blocked_ip(
    conn: &mut PgConnection,
    t: Uuid,
    ip: &str,
    block_type: &str,
) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT b.id FROM "BlockedIp" b
           WHERE b.tenant_id=$1::uuid AND b.ip=$2
             AND b."isActive"=true AND b.whitelisted=false
             AND b."blockType"=$3
             AND (b."expiresAt" IS NULL
                  OR b."expiresAt" > (now() AT TIME ZONE 'UTC'))
           LIMIT 1"#,
    )
    .bind(t)
    .bind(ip)
    .bind(block_type)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

/// Node findLiveBlockedPhone (phone already normalised).
pub(super) async fn live_blocked_phone(
    conn: &mut PgConnection,
    t: Uuid,
    phone: &str,
) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT b.id FROM "BlockedPhone" b
           WHERE b.tenant_id=$1::uuid AND b.phone=$2
             AND b."isActive"=true AND b.whitelisted=false
             AND (b."expiresAt" IS NULL
                  OR b."expiresAt" > (now() AT TIME ZONE 'UTC'))
           LIMIT 1"#,
    )
    .bind(t)
    .bind(phone)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some())
}

/// Node getAutoBlockStats: four counts, one snapshot statement.
/// Counts only — no blocked values selected.
pub(super) async fn auto_block_stats(conn: &mut PgConnection, t: Uuid) -> Result<Value, ApiError> {
    let row: (i64, i64, i64, i64) = sqlx::query_as(
        r#"SELECT
             (SELECT count(*)::bigint FROM "BlockedIp"
              WHERE tenant_id=$1::uuid AND "isActive"=true),
             (SELECT count(*)::bigint FROM "BlockedIp"
              WHERE tenant_id=$1::uuid AND "isActive"=true
                AND "autoBlocked"=true),
             (SELECT count(*)::bigint FROM "BlockedPhone"
              WHERE tenant_id=$1::uuid AND "isActive"=true),
             (SELECT count(*)::bigint FROM "BlockedPhone"
              WHERE tenant_id=$1::uuid AND "isActive"=true
                AND "autoBlocked"=true)"#,
    )
    .bind(t)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(json!({
        "ipBlocks": {"total": row.0, "auto": row.1},
        "phoneBlocks": {"total": row.2, "auto": row.3},
    }))
}
