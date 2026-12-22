//! Order-SMS SQL (Node order-sms-drizzle.repository.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "order-sms query failed");
    ApiError(HttpError::internal())
}

pub(super) const LOG_JSON: &str = concat!(
    "jsonb_build_object('tenantId',l.tenant_id,'id',l.id,",
    "'orderId',l.\"orderId\",'displayId',l.\"displayId\",",
    "'eventType',l.\"eventType\",'fromStatus',l.\"fromStatus\",",
    "'toStatus',l.\"toStatus\",'transitionId',l.\"transitionId\",",
    "'recipient',l.recipient,'message',l.message,'status',l.status,",
    "'segments',l.segments,'costUnits',l.\"costUnits\",",
    "'attempts',l.attempts,'providerMessageId',l.\"providerMessageId\",",
    "'providerResponse',l.\"providerResponse\",",
    "'remainingBalanceAfter',l.\"remainingBalanceAfter\",",
    "'error',l.error,'dedupeKey',l.\"dedupeKey\",",
    "'createdAt',to_char(l.\"createdAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),",
    "'updatedAt',to_char(l.\"updatedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),",
    "'sentAt',CASE WHEN l.\"sentAt\" IS NULL THEN NULL ELSE ",
    "to_char(l.\"sentAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END,",
    "'failedAt',CASE WHEN l.\"failedAt\" IS NULL THEN NULL ELSE ",
    "to_char(l.\"failedAt\",'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END)"
);
fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Stored sms setting rows as {type,enabled,config} JSON.
pub(super) async fn setting_rows(conn: &mut PgConnection, t: Uuid) -> Result<Vec<Value>, ApiError> {
    let r: Vec<(Value,)> = sqlx::query_as(
        "SELECT jsonb_build_object('type',type,'enabled',enabled,'config',config) \
         FROM \"NotificationSetting\" \
         WHERE tenant_id=$1::uuid AND channel='sms' ORDER BY type ASC, id ASC",
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.into_iter().map(|x| x.0).collect())
}

pub(super) async fn status_names(
    conn: &mut PgConnection,
    t: Uuid,
) -> Result<Vec<String>, ApiError> {
    let r: Vec<(String,)> = sqlx::query_as(
        "SELECT name FROM \"OrderStatus\" WHERE tenant_id=$1::uuid \
         ORDER BY \"sortOrder\" ASC, id ASC",
    )
    .bind(t)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.into_iter().map(|x| x.0).collect())
}

pub(super) async fn prev_config(
    conn: &mut PgConnection,
    t: Uuid,
    event_type: &str,
) -> Result<Value, ApiError> {
    let r: Option<(Option<Value>,)> = sqlx::query_as(
        "SELECT config FROM \"NotificationSetting\" \
         WHERE tenant_id=$1::uuid AND channel='sms' AND type=$2 LIMIT 1",
    )
    .bind(t)
    .bind(event_type)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.and_then(|x| x.0).unwrap_or_else(|| serde_json::json!({})))
}

/// Upsert one sms setting row; returns {type,enabled,config}.
pub(super) async fn upsert_setting(
    conn: &mut PgConnection,
    t: Uuid,
    event_type: &str,
    enabled: bool,
    config: Value,
) -> Result<Value, ApiError> {
    let r: (Value,) = sqlx::query_as(
        "INSERT INTO \"NotificationSetting\" AS ns \
         (tenant_id,id,channel,type,enabled,config,\"createdAt\",\"updatedAt\") \
         VALUES ($1::uuid,$2,'sms',$3,$4,$5::jsonb,\
                 (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) \
         ON CONFLICT (tenant_id,channel,type) DO UPDATE SET \
           enabled=EXCLUDED.enabled, config=EXCLUDED.config, \
           \"updatedAt\"=(now() AT TIME ZONE 'UTC') \
         RETURNING jsonb_build_object('type',ns.type,'enabled',ns.enabled,\
                                      'config',ns.config)",
    )
    .bind(t)
    .bind(Uuid::new_v4().to_string())
    .bind(event_type)
    .bind(enabled)
    .bind(config)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.0)
}

pub(super) struct LogFilter<'a> {
    pub status: Option<&'a str>,
    pub order_id: Option<&'a str>,
    pub event_type: Option<&'a str>,
    pub search: Option<&'a str>,
}

pub(super) async fn list_logs(
    conn: &mut PgConnection,
    t: Uuid,
    filter: LogFilter<'_>,
    skip: i64,
    take: i64,
) -> Result<(Vec<Value>, i64), ApiError> {
    let status = filter.status.filter(|v| !v.is_empty());
    let order_id = filter.order_id.filter(|v| !v.is_empty());
    let event_type = filter.event_type.filter(|v| !v.is_empty());
    let search = filter
        .search
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|v| format!("%{}%", escape_like(v)));
    let where_sql = "l.tenant_id=$1::uuid \
        AND ($2::text IS NULL OR l.status=$2) \
        AND ($3::text IS NULL OR l.\"orderId\"=$3) \
        AND ($4::text IS NULL OR l.\"eventType\"=$4) \
        AND ($5::text IS NULL OR l.recipient LIKE $5 ESCAPE '\\')";
    let total: Option<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(
        format!("SELECT count(*)::text FROM \"OrderSmsLog\" l WHERE {where_sql}").as_str(),
    ))
    .bind(t)
    .bind(status)
    .bind(order_id)
    .bind(event_type)
    .bind(&search)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let total = total.and_then(|x| x.0.parse().ok()).unwrap_or(0);
    let sql = format!(
        "SELECT {LOG_JSON} AS j FROM \"OrderSmsLog\" l WHERE {where_sql} \
         ORDER BY l.\"createdAt\" DESC, l.id DESC LIMIT $6 OFFSET $7"
    );
    let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(status)
        .bind(order_id)
        .bind(event_type)
        .bind(&search)
        .bind(take)
        .bind(skip)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok((r.into_iter().map(|x| x.0).collect(), total))
}
