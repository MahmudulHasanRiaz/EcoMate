//! Thin security-dashboard handlers (Node dashboard-query.service.ts).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct SecurityDashboardState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}
fn now_iso(offset_ms: i64) -> String {
    let t = time::OffsetDateTime::now_utc() + time::Duration::milliseconds(offset_ms);
    t.format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

pub async fn summary(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let hour_ago = now_iso(-3_600_000);
    let day_ago = now_iso(-86_400_000);
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let e: (String, String, String, String) = sqlx::query_as(
                r#"SELECT COUNT(*) FILTER (WHERE "timestamp" >= $2::timestamptz)::text,
                          COUNT(*) FILTER (WHERE "timestamp" >= $3::timestamptz)::text,
                          COUNT(*) FILTER (WHERE "timestamp" >= $3::timestamptz
                            AND "eventType"='auto_block_created')::text,
                          COUNT(*) FILTER (WHERE "timestamp" >= $3::timestamptz
                            AND severity::text='CRITICAL')::text
                   FROM "SecurityEvent" WHERE tenant_id=$1::uuid"#,
            )
            .bind(t)
            .bind(&hour_ago)
            .bind(&day_ago)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let b: (String, String) = sqlx::query_as(
                r#"SELECT (SELECT COUNT(*) FROM "BlockedIp"
                             WHERE tenant_id=$1::uuid AND "isActive"=true)::text,
                          (SELECT COUNT(*) FROM "BlockedPhone"
                             WHERE tenant_id=$1::uuid AND "isActive"=true)::text"#,
            )
            .bind(t)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let top: Option<(String, i64)> = sqlx::query_as(
                r#"SELECT "eventType", count FROM "SecurityEventDaily"
                   WHERE tenant_id=$1::uuid
                     AND date >= ($2::timestamptz AT TIME ZONE 'UTC')::date
                   ORDER BY count DESC, date DESC, "eventType" ASC LIMIT 1"#,
            )
            .bind(t)
            .bind(&day_ago)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let num = |s: &str| s.parse::<i64>().unwrap_or(0);
            Ok::<_, ApiError>(json!({
                "totalEvents1h": num(&e.0),
                "totalEvents24h": num(&e.1),
                "activeBlocks": num(&b.0) + num(&b.1),
                "autoBlocks24h": num(&e.2),
                "criticalEvents24h": num(&e.3),
                "topEventType": top.map(|(event_type, count)| {
                    json!({"eventType": event_type, "count": count})
                }),
                // Node drizzle path hardcodes this; preserved verbatim.
                "redisStatus": "connected",
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn timeline(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<TimelineQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let limit: i64 = q
        .limit
        .as_deref()
        .map(|v| {
            v.parse::<i64>()
                .map_err(|_| ApiError::bad("Validation failed (numeric string is expected)"))
        })
        .transpose()?
        .unwrap_or(50);
    let page_size = if limit == 0 { 50 } else { limit }.min(100);
    let has_cursor = q.cursor.is_some();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // Cursor timestamp resolved in-query (Node: unknown cursor
            // adds no condition).
            let sql = format!(
                r#"SELECT jsonb_build_object(
                     'id',id,'eventType',"eventType",'severity',severity::text,
                     'category',category::text,'source',source,
                     'timestamp',{},
                     'actorType',"actorType"::text,'ipAddress',"ipAddress",
                     'userId',"userId",'description',description,
                     'riskScore',"riskScore",'correlationId',"correlationId") AS j
                   FROM "SecurityEvent"
                   WHERE tenant_id=$1::uuid
                     AND ($2::text IS NULL OR severity::text=$2)
                     AND ($3::text IS NULL OR category::text=$3)
                     AND ($4::text IS NULL OR "eventType"=$4)
                     AND ($5::text IS NULL OR "timestamp" < COALESCE(
                       (SELECT "timestamp" FROM "SecurityEvent"
                        WHERE tenant_id=$1::uuid AND id=$5 LIMIT 1),
                       'infinity'::timestamptz))
                   ORDER BY "timestamp" DESC, id ASC LIMIT $6"#,
                repo::TS
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&q.severity)
                .bind(&q.category)
                .bind(&q.event_type)
                .bind(&q.cursor)
                .bind(page_size + 1)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let (total,): (String,) = sqlx::query_as(
                r#"SELECT COUNT(*)::text FROM "SecurityEvent"
                   WHERE tenant_id=$1::uuid
                     AND ($2::text IS NULL OR severity::text=$2)
                     AND ($3::text IS NULL OR category::text=$3)
                     AND ($4::text IS NULL OR "eventType"=$4)
                     AND ($5::text IS NULL OR "timestamp" < COALESCE(
                       (SELECT "timestamp" FROM "SecurityEvent"
                        WHERE tenant_id=$1::uuid AND id=$5 LIMIT 1),
                       'infinity'::timestamptz))"#,
            )
            .bind(t)
            .bind(&q.severity)
            .bind(&q.category)
            .bind(&q.event_type)
            .bind(&q.cursor)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut items: Vec<Value> = rows.into_iter().map(|x| x.0).collect();
            if items.len() as i64 > page_size {
                items.pop();
            }
            Ok::<_, ApiError>(json!({
                "items": items,
                "total": total.parse::<i64>().unwrap_or(0),
                "page": if has_cursor { -1 } else { 1 },
                "pageSize": page_size,
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn trends(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<TrendsQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let interval = q.interval.as_deref().unwrap_or("hourly").to_string();
    let hourly = interval == "hourly";
    let to = q.to.clone().unwrap_or_else(|| now_iso(0));
    let from = q.from.clone().unwrap_or_else(|| now_iso(-86_400_000));
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let (table, bucket, range, order) = if hourly {
                (
                    "\"SecurityEventHourly\"",
                    "to_char(bucket AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
                    "bucket >= $2::timestamptz AND bucket <= $3::timestamptz",
                    "bucket",
                )
            } else {
                (
                    "\"SecurityEventDaily\"",
                    "to_char(date,'YYYY-MM-DD\"T\"00:00:00.000\"Z\"')",
                    "date >= ($2::timestamptz AT TIME ZONE 'UTC')::date \
                     AND date <= ($3::timestamptz AT TIME ZONE 'UTC')::date",
                    "date",
                )
            };
            let sql = format!(
                r#"SELECT jsonb_build_object('bucket',{bucket},'count',count,
                     'severity',severity::text,'eventType',"eventType") AS j
                   FROM {table}
                   WHERE tenant_id=$1::uuid AND {range}
                     AND ($4::text IS NULL OR severity::text=$4)
                     AND ($5::text IS NULL OR "eventType"=$5)
                     AND ($6::text IS NULL OR category::text=$6)
                   ORDER BY {order} ASC, "eventType" ASC, severity ASC, category ASC"#
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&from)
                .bind(&to)
                .bind(&q.severity)
                .bind(&q.event_type)
                .bind(&q.category)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "data": rows.into_iter().map(|x| x.0).collect::<Vec<_>>(),
                "interval": interval,
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn top_offenders(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<OffendersQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let window = q.window.as_deref().unwrap_or("24h").to_string();
    let ms = match window.as_str() {
        "1h" => -3_600_000,
        "7d" => -604_800_000,
        _ => -86_400_000,
    };
    let since = now_iso(ms);
    let limit: i64 = q
        .limit
        .as_deref()
        .map(|v| {
            v.parse::<i64>()
                .map_err(|_| ApiError::bad("Validation failed (numeric string is expected)"))
        })
        .transpose()?
        .unwrap_or(10);
    let actor = q.actor_type.filter(|a| {
        matches!(
            a.as_str(),
            "IP" | "USER" | "SESSION" | "BROWSER_TRUST" | "SYSTEM"
        )
    });
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object(
                     'actorType',"actorType"::text,
                     'actorId',COALESCE("ipAddress","userId",'unknown'),
                     'count',COUNT(*)::int,
                     'lastSeen',to_char(MAX("timestamp") AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
                   FROM "SecurityEvent"
                   WHERE tenant_id=$1::uuid AND "timestamp" >= $2::timestamptz
                     AND ("ipAddress" IS NOT NULL OR "userId" IS NOT NULL)
                     AND ($4::text IS NULL OR "actorType"::text=$4)
                   GROUP BY "actorType", COALESCE("ipAddress","userId",'unknown')
                   ORDER BY COUNT(*) DESC, "actorType" ASC,
                     COALESCE("ipAddress","userId",'unknown') ASC LIMIT $3"#,
            )
            .bind(t)
            .bind(&since)
            .bind(limit)
            .bind(&actor)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "items": rows.into_iter().map(|x| x.0).collect::<Vec<_>>(),
                "window": window,
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn block_activity(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let to = q.to.clone().unwrap_or_else(|| now_iso(0));
    let from = q.from.clone().unwrap_or_else(|| now_iso(-7 * 86_400_000));
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, String, String, i64)> = sqlx::query_as(
                r#"SELECT date::text, "blockSource", "targetType", count
                   FROM "SecurityBlockDaily"
                   WHERE tenant_id=$1::uuid
                     AND date >= ($2::timestamptz AT TIME ZONE 'UTC')::date
                     AND date <= ($3::timestamptz AT TIME ZONE 'UTC')::date
                   ORDER BY date ASC, "blockSource" ASC, "targetType" ASC"#,
            )
            .bind(t)
            .bind(&from)
            .bind(&to)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // Node grouping verbatim (insertion order by date).
            let mut data: Vec<Value> = Vec::new();
            for (date, source, target, count) in rows {
                if !data.iter().any(|d| d["date"] == json!(date)) {
                    data.push(json!({"date": date, "autoBlocks": 0,
                        "manualBlocks": 0, "ipBlocks": 0, "phoneBlocks": 0}));
                }
                let Some(entry) = data.iter_mut().find(|d| d["date"] == json!(date)) else {
                    continue;
                };
                let add = |e: &mut Value, k: &str| {
                    e[k] = json!(e[k].as_i64().unwrap_or(0) + count);
                };
                if source == "auto" {
                    add(entry, "autoBlocks");
                } else {
                    add(entry, "manualBlocks");
                }
                if target == "ip" {
                    add(entry, "ipBlocks");
                } else {
                    add(entry, "phoneBlocks");
                }
            }
            Ok::<_, ApiError>(json!({"data": data, "interval": "daily"}))
        })
    })
    .await?;
    Ok(Json(out))
}

async fn event_detail(
    s: &SecurityDashboardState,
    t: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    with_tenant(&s.db, t, ro(), |conn| {
        let id = id.to_string();
        Box::pin(async move {
            let sql = format!(
                r#"SELECT jsonb_build_object(
                     'id',id,'eventType',"eventType",'severity',severity::text,
                     'category',category::text,'source',source,
                     'timestamp',{},
                     'actorType',"actorType"::text,'ipAddress',"ipAddress",
                     'userId',"userId",'sessionId',"sessionId",
                     'browserTrustId',"browserTrustId",'phone',phone,
                     'trustTier',"trustTier",'description',description,
                     'riskScore',"riskScore",'metadata',metadata,
                     'metadataVersion',"metadataVersion",
                     'correlationId',"correlationId",
                     'parentCorrelationId',"parentCorrelationId",
                     'retentionOverride',"retentionOverride",
                     'createdAt',to_char("createdAt" AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j
                   FROM "SecurityEvent"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
                repo::TS
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.map(|x| x.0))
        })
    })
    .await
}

pub async fn get_event(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    event_detail(&s, t, &p1)
        .await?
        .map(Json)
        .ok_or_else(|| ApiError::not_found(format!("Security event {p1} not found")))
}

pub async fn get_chain(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let event = event_detail(&s, t, &p1)
        .await?
        .ok_or_else(|| ApiError::not_found(format!("Security event {p1} not found")))?;
    let correlation = event["correlationId"].as_str().unwrap_or(&p1).to_string();
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT jsonb_build_object(
                     'id',id,'eventType',"eventType",'severity',severity::text,
                     'timestamp',{},
                     'description',description,
                     'depth',CASE WHEN "parentCorrelationId"=$2
                                    OR "correlationId"=$2 THEN 0 ELSE 1 END) AS j
                   FROM "SecurityEvent"
                   WHERE tenant_id=$1::uuid AND ("correlationId"=$2
                     OR "parentCorrelationId"=$2 OR id=$2)
                   ORDER BY "timestamp" ASC, id ASC"#,
                repo::TS
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&correlation)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|x| x.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn get_retention(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id',id,'category',category::text,
                     'severity',severity::text,'retentionDays',"retentionDays",
                     'criticalRetentionDays',"criticalRetentionDays") AS j
                   FROM "SecurityRetentionPolicy"
                   WHERE tenant_id=$1::uuid ORDER BY category ASC, severity ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "policies": rows.into_iter().map(|x| x.0).collect::<Vec<_>>()
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn put_retention(
    State(s): State<SecurityDashboardState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<RetentionBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let days = dto
        .retention_days
        .as_ref()
        .and_then(whole_days)
        .ok_or_else(|| {
            ApiError::bad(
                "retentionDays must be a whole number >= 1 (0 would purge the whole category on the next sweep)",
            )
        })?;
    let critical = match &dto.critical_retention_days {
        None | Some(Value::Null) => None,
        Some(v) => Some(whole_days(v).ok_or_else(|| {
            ApiError::bad("criticalRetentionDays must be a whole number >= 1 when provided")
        })?),
    };
    let category = dto.category.unwrap_or_default();
    let severity = dto.severity.unwrap_or_default();
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r: (Value,) = sqlx::query_as(
                r#"INSERT INTO "SecurityRetentionPolicy"
                     (tenant_id,id,tenant,category,severity,
                      "retentionDays","criticalRetentionDays")
                   VALUES ($1::uuid,$2,$1::uuid::text,
                           $3::"SecurityEventCategory",
                           $4::"SecurityEventSeverity",$5,$6)
                   ON CONFLICT (tenant_id,category,severity) DO UPDATE SET
                     "retentionDays"=EXCLUDED."retentionDays",
                     "criticalRetentionDays"=EXCLUDED."criticalRetentionDays"
                   RETURNING jsonb_build_object('id',id,'category',category::text,
                     'severity',severity::text,'retentionDays',"retentionDays",
                     'criticalRetentionDays',"criticalRetentionDays") AS j"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&category)
            .bind(&severity)
            .bind(days)
            .bind(critical)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}
