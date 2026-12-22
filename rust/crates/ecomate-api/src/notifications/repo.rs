//! Notification SQL (Node notifications-drizzle.repository.ts +
//! notifications-send-log-drizzle.repository.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    // Node rethrows unique races as P2002; surface as 409 here.
    if e.as_database_error().and_then(|d| d.code()).as_deref() == Some("23505") {
        return ApiError::conflict(
            "Unique constraint failed (NotificationSetting tenant/channel/type)",
        );
    }
    tracing::error!(error = %e, "notifications query failed");
    ApiError(HttpError::internal())
}

pub(super) const SETTING_JSON: &str = concat!(
    "jsonb_build_object('tenantId',ns.tenant_id,'id',ns.id,",
    "'channel',ns.channel,'type',ns.type,'enabled',ns.enabled,",
    "'config',ns.config,",
    "'createdAt',to_char(ns.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),",
    "'updatedAt',to_char(ns.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))"
);
pub(super) const LOG_JSON: &str = concat!(
    "jsonb_build_object('tenantId',nl.tenant_id,'id',nl.id,",
    "'channel',nl.channel,'eventType',nl.\"eventType\",",
    "'recipient',nl.recipient,'subject',nl.subject,'content',nl.content,",
    "'status',nl.status,'error',nl.error,'metadata',nl.metadata,",
    "'sentAt',to_char(nl.\"sentAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))"
);

pub(super) async fn list_settings(
    conn: &mut PgConnection,
    t: Uuid,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {SETTING_JSON} AS j FROM \"NotificationSetting\" ns \
         WHERE ns.tenant_id=$1::uuid ORDER BY ns.\"createdAt\" ASC, ns.id ASC"
    );
    let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.into_iter().map(|x| x.0).collect())
}

pub(super) async fn list_logs(
    conn: &mut PgConnection,
    t: Uuid,
    page: i64,
    per_page: i64,
    channel: Option<&str>,
    status: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    // Falsy filter = no predicate (Node service/repo).
    let channel = channel.filter(|v| !v.is_empty());
    let status = status.filter(|v| !v.is_empty());
    let where_sql = "nl.tenant_id=$1::uuid \
        AND ($2::text IS NULL OR nl.channel=$2) \
        AND ($3::text IS NULL OR nl.status=$3)";
    let total: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(
        format!("SELECT count(*)::text FROM \"NotificationLog\" nl WHERE {where_sql}").as_str(),
    ))
    .bind(t)
    .bind(channel)
    .bind(status)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let total = total.and_then(|x| x.0.parse().ok()).unwrap_or(0);
    let sql = format!(
        "SELECT {LOG_JSON} AS j FROM \"NotificationLog\" nl WHERE {where_sql} \
         ORDER BY nl.\"sentAt\" DESC, nl.id DESC LIMIT $4 OFFSET $5"
    );
    let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(channel)
        .bind(status)
        .bind(per_page)
        .bind((page - 1) * per_page)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok((r.into_iter().map(|x| x.0).collect(), total))
}

/// Setting presence + enabled only (send-log repo).
pub(super) async fn setting_enabled(
    conn: &mut PgConnection,
    t: Uuid,
    channel: &str,
    setting_type: &str,
) -> Result<Option<bool>, ApiError> {
    let r: Option<(bool,)> = sqlx::query_as(
        "SELECT enabled FROM \"NotificationSetting\" \
         WHERE tenant_id=$1::uuid AND channel=$2 AND type=$3 LIMIT 1",
    )
    .bind(t)
    .bind(channel)
    .bind(setting_type)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

pub(super) struct LogInput<'a> {
    pub id: Option<&'a str>,
    pub channel: &'a str,
    pub event_type: &'a str,
    pub recipient: &'a str,
    pub subject: Option<&'a str>,
    pub content: Option<&'a str>,
    pub status: &'a str,
    pub error: Option<&'a str>,
    pub metadata: Value,
}

pub(super) async fn create_log(
    conn: &mut PgConnection,
    t: Uuid,
    input: LogInput<'_>,
) -> Result<Value, ApiError> {
    let sql = format!(
        "INSERT INTO \"NotificationLog\" AS nl \
         (tenant_id,id,channel,\"eventType\",recipient,subject,content,\
          status,error,metadata,\"sentAt\") \
         VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,\
                 (now() AT TIME ZONE 'UTC')) \
         RETURNING {LOG_JSON} AS j"
    );
    let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(
            input
                .id
                .map(str::to_string)
                .unwrap_or_else(|| Uuid::new_v4().to_string()),
        )
        .bind(input.channel)
        .bind(input.event_type)
        .bind(input.recipient)
        .bind(input.subject)
        .bind(input.content)
        .bind(input.status)
        .bind(input.error)
        .bind(input.metadata)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.0)
}

/// Settle a pending log after dispatch (sent clears error).
pub(super) async fn update_log_status(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    status: &str,
    error: Option<&str>,
) -> Result<Value, ApiError> {
    let sql = format!(
        "UPDATE \"NotificationLog\" AS nl SET status=$3, error=$4, \
         \"sentAt\"=(now() AT TIME ZONE 'UTC') \
         WHERE nl.tenant_id=$1::uuid AND nl.id=$2 RETURNING {LOG_JSON} AS j"
    );
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(status)
        .bind(error)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    r.map(|x| x.0)
        .ok_or_else(|| ApiError::not_found("Notification log not found"))
}
