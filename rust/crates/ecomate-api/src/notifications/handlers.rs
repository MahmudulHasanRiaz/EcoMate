//! Thin notification handlers (Node notifications.service.ts).
//! Email dispatch (wave 28): pending log row, tenant mail
//! dispatch (SAAS relay reference = log id / BYO direct), then
//! the log settles sent/failed — never a false success.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct NotificationsState {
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

pub async fn find_all_settings(
    State(s): State<NotificationsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::list_settings(conn, t).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

pub async fn create_setting(
    State(s): State<NotificationsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<SettingBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (channel, setting_type) = validate_create(&body)?;
    let enabled_present = body.enabled.is_some();
    let enabled = body.enabled.flatten();
    let config_present = body.config.is_some();
    let config = body.config.clone().flatten();
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Node upsert: provided-only enabled/config legs,
            // defaults enabled=true/config='{}' on insert.
            let sql = format!(
                "INSERT INTO \"NotificationSetting\" AS ns \
                 (tenant_id,id,channel,type,enabled,config,\"createdAt\",\"updatedAt\") \
                 VALUES ($1::uuid,$2,$3,$4,\
                   CASE WHEN $5::boolean THEN $6::boolean ELSE true END,\
                   CASE WHEN $7::boolean THEN $8::jsonb ELSE '{{}}'::jsonb END,\
                   (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) \
                 ON CONFLICT (tenant_id,channel,type) DO UPDATE SET \
                   enabled=CASE WHEN $5::boolean THEN EXCLUDED.enabled ELSE ns.enabled END,\
                   config=CASE WHEN $7::boolean THEN EXCLUDED.config ELSE ns.config END,\
                   \"updatedAt\"=(now() AT TIME ZONE 'UTC') \
                 WHERE ns.tenant_id=$1::uuid \
                 RETURNING {} AS j",
                repo::SETTING_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&channel)
                .bind(&setting_type)
                .bind(enabled_present)
                .bind(enabled)
                .bind(config_present)
                .bind(config)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::conflict("NotificationSetting upsert conflict"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn update_setting(
    State(s): State<NotificationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Json(body): Json<SettingBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    validate_update(&body)?;
    let config_present = body.config.is_some();
    let config = body.config.clone().flatten();
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Provided fields only; updatedAt always bumps.
            let sql = format!(
                "UPDATE \"NotificationSetting\" AS ns SET \
                   channel=CASE WHEN $3::boolean THEN $4 ELSE ns.channel END,\
                   type=CASE WHEN $5::boolean THEN $6 ELSE ns.type END,\
                   enabled=CASE WHEN $7::boolean THEN $8::boolean ELSE ns.enabled END,\
                   config=CASE WHEN $9::boolean THEN $10::jsonb ELSE ns.config END,\
                   \"updatedAt\"=(now() AT TIME ZONE 'UTC') \
                 WHERE ns.tenant_id=$1::uuid AND ns.id=$2 \
                 RETURNING {} AS j",
                repo::SETTING_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .bind(body.channel.is_some())
                .bind(&body.channel)
                .bind(body.setting_type.is_some())
                .bind(&body.setting_type)
                .bind(body.enabled.is_some())
                .bind(body.enabled.flatten())
                .bind(config_present)
                .bind(config)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Notification setting not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn remove_setting(
    State(s): State<NotificationsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "DELETE FROM \"NotificationSetting\" AS ns \
                 WHERE ns.tenant_id=$1::uuid AND ns.id=$2 RETURNING {} AS j",
                repo::SETTING_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&p1)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Notification setting not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

pub async fn send(
    State(s): State<NotificationsState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<SendBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let v = validate_send(&body)?;
    let setting = with_tenant(&s.db, t, ro(), |conn| {
        let channel = v.channel.clone();
        let event_type = v.event_type.clone();
        Box::pin(async move { repo::setting_enabled(conn, t, &channel, &event_type).await })
    })
    .await?;
    match send_branch(&v.channel, setting) {
        SendBranch::Dispatch => {
            let metadata = match &user {
                Some(Extension(u)) => json!({"performedBy": u.user_id}),
                None => json!({}),
            };
            let log_id = Uuid::new_v4().to_string();
            // Pending row first: relay reference = log id, so a
            // retry of this request shape cannot double-charge.
            let (ch, et, rc, sj, ct) = (
                v.channel.clone(),
                v.event_type.clone(),
                v.recipient.clone(),
                v.subject.clone(),
                v.content.clone(),
            );
            with_tenant(&s.db, t, TxOptions::default(), |conn| {
                let log_id = log_id.clone();
                Box::pin(async move {
                    repo::create_log(
                        conn,
                        t,
                        repo::LogInput {
                            id: Some(&log_id),
                            channel: &ch,
                            event_type: &et,
                            recipient: &rc,
                            subject: sj.as_deref(),
                            content: ct.as_deref(),
                            status: "pending",
                            error: None,
                            metadata,
                        },
                    )
                    .await
                })
            })
            .await?;
            let content = v.content.clone().unwrap_or_default();
            let is_html = content.contains('<');
            let mail = crate::mail::TenantMail {
                to: v.recipient.clone(),
                subject: v
                    .subject
                    .clone()
                    .filter(|x| !x.trim().is_empty())
                    .unwrap_or_else(|| "Notification".into()),
                html: is_html.then(|| content.clone()),
                text: (!is_html).then_some(content),
                reply_to: None,
            };
            let (status, error) =
                match crate::mail::send_tenant_email(&s.db, t, &mail, &log_id).await {
                    Ok(()) => ("sent", None),
                    Err(e) => (
                        "failed",
                        Some(
                            e.message
                                .as_str()
                                .unwrap_or("Email dispatch failed")
                                .to_string(),
                        ),
                    ),
                };
            let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    repo::update_log_status(conn, t, &log_id, status, error.as_deref()).await
                })
            })
            .await?;
            Ok(Json(row))
        }
        SendBranch::LogFailed(error) => {
            let error = if error == "channel_not_implemented" {
                format!("channel_not_implemented: {}", v.channel)
            } else {
                error.to_string()
            };
            let metadata = match &user {
                Some(Extension(u)) => json!({"performedBy": u.user_id}),
                None => json!({}),
            };
            let row = with_tenant(&s.db, t, TxOptions::default(), |conn| {
                Box::pin(async move {
                    repo::create_log(
                        conn,
                        t,
                        repo::LogInput {
                            id: None,
                            channel: &v.channel,
                            event_type: &v.event_type,
                            recipient: &v.recipient,
                            subject: v.subject.as_deref(),
                            content: v.content.as_deref(),
                            status: "failed",
                            error: Some(&error),
                            metadata,
                        },
                    )
                    .await
                })
            })
            .await?;
            Ok(Json(row))
        }
    }
}

pub async fn find_all_logs(
    State(s): State<NotificationsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<LogsQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Controller NaN defaults, service clamps.
    let page = q.page.as_deref().and_then(parse_int_js).unwrap_or(1).max(1);
    let per_page = q
        .per_page
        .as_deref()
        .and_then(parse_int_js)
        .unwrap_or(20)
        .clamp(1, 100);
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::list_logs(
                conn,
                t,
                page,
                per_page,
                q.channel.as_deref(),
                q.status.as_deref(),
            )
            .await
        })
    })
    .await?;
    Ok(Json(json!({
        "data": data,
        "meta": {"total": total, "page": page, "perPage": per_page,
                 "totalPages": (total + per_page - 1) / per_page},
    })))
}
