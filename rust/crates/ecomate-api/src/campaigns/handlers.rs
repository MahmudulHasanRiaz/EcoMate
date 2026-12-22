//! Thin campaign handlers (Node campaigns.service.ts).
//! send/sendTest: email-queue enqueue leg not ported = honest 501
//! BEFORE any claim/status flip, so no campaign strands in
//! 'sending' (claim/finalize SQL in campaigns-send repo is ready
//! to wire once the queue leg lands).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;
#[derive(Clone)]
pub struct CampaignsState {
    pub db: Arc<DbPool>,
}
fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError::bad("Tenant context required"))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

pub async fn list_templates(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} AS j FROM "EmailTemplate" t WHERE t.tenant_id=$1 ORDER BY t."createdAt" DESC, t.id DESC"#,
                repo::TEMPLATE_JSON
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(Value::Array(rows.into_iter().map(|r| r.0).collect()))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn create_template(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<CreateTemplate>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let name = required(d.name, "name")?;
    let subject = required(d.subject, "subject")?;
    let body = required(d.body, "body")?;
    if let Some(v) = &d.variables
        && !v.is_array()
        && !v.is_null()
    {
        return Err(ApiError::bad("variables must be an array"));
    }
    // Node: variables ?? [] on create.
    let variables = match d.variables {
        Some(v) if !v.is_null() => v.to_string(),
        _ => "[]".to_string(),
    };
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"INSERT INTO "EmailTemplate" AS t (tenant_id,id,name,subject,body,variables,"isActive","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,
                repo::TEMPLATE_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(name)
                .bind(subject)
                .bind(body)
                .bind(variables)
                .bind(d.is_active.unwrap_or(true))
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update_template(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<UpdateTemplate>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Node strips undefined; variables set only when != null.
    let variables = d.variables.filter(|v| !v.is_null()).map(|v| v.to_string());
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"UPDATE "EmailTemplate" AS t SET name=COALESCE($3,name),subject=COALESCE($4,subject),body=COALESCE($5,body),variables=COALESCE($6::jsonb,variables),"isActive"=COALESCE($7,"isActive"),"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE t.tenant_id=$1 AND t.id=$2 RETURNING {} AS j"#,
                repo::TEMPLATE_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(d.name)
                .bind(d.subject)
                .bind(d.body)
                .bind(variables)
                .bind(d.is_active)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Template not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn remove_template(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Campaigns' templateId SET NULL via FK, as Node.
            let r =
                sqlx::query(r#"DELETE FROM "EmailTemplate" AS t WHERE t.tenant_id=$1 AND t.id=$2"#)
                    .bind(t)
                    .bind(&id)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            if r.rows_affected() == 0 {
                return Err(ApiError::not_found("Template not found"));
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    // Node service returns void.
    Ok(Json(Value::Null))
}

pub async fn list(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Node: page passed through (parseInt or 1), perPage clamped.
    let page: i64 = q.page.as_deref().and_then(|x| x.parse().ok()).unwrap_or(1);
    let per: i64 = q
        .per_page
        .as_deref()
        .and_then(|x| x.parse().ok())
        .unwrap_or(20)
        .clamp(1, 100);
    let status = q.status.filter(|x| !x.is_empty());
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} || jsonb_build_object('template',CASE WHEN t.id IS NULL THEN NULL ELSE jsonb_build_object('id',t.id,'name',t.name) END) AS j FROM "EmailCampaign" c {} WHERE c.tenant_id=$1 AND ($2::text IS NULL OR c.status=$2::"CampaignStatus") ORDER BY c."createdAt" DESC, c.id DESC LIMIT $3 OFFSET $4"#,
                repo::CAMPAIGN_JSON,
                repo::TEMPLATE_JOIN
            );
            let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&status)
                .bind(per)
                .bind((page - 1) * per)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            let count: (i64,) = sqlx::query_as(
                r#"SELECT count(*) FROM "EmailCampaign" c WHERE c.tenant_id=$1 AND ($2::text IS NULL OR c.status=$2::"CampaignStatus")"#,
            )
            .bind(t)
            .bind(&status)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "data": rows.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                "meta": repo::meta(count.0, page, per)
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn create(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<CreateCampaign>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let name = required(d.name, "name")?;
    let subject = required(d.subject, "subject")?;
    // Node: recipients ?? [], segmentFilter ?? {} on create.
    let recipients = match d.recipients {
        Some(v) if !v.is_null() => v.to_string(),
        _ => "[]".to_string(),
    };
    let segment = match d.segment_filter {
        Some(v) if !v.is_null() => v.to_string(),
        _ => "{}".to_string(),
    };
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if let Some(tid) = d.template_id.as_deref().filter(|x| !x.is_empty()) {
                repo::assert_template(conn, t, tid).await?;
            }
            let sql = format!(
                r#"INSERT INTO "EmailCampaign" AS c (tenant_id,id,name,subject,"templateId",content,recipients,"segmentFilter","scheduledAt","sentAt",status,"totalSent","totalFailed","createdBy","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,($9::timestamptz AT TIME ZONE 'UTC'),NULL,'draft',0,0,NULL,(now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) RETURNING {} AS j"#,
                repo::CAMPAIGN_JSON
            );
            let r: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(name)
                .bind(subject)
                .bind(d.template_id)
                .bind(d.content)
                .bind(recipients)
                .bind(segment)
                .bind(d.scheduled_at)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.0)
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn get_one(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let sql = format!(
                r#"SELECT {} || jsonb_build_object('template',CASE WHEN t.id IS NULL THEN NULL ELSE {} END) AS j FROM "EmailCampaign" c {} WHERE c.tenant_id=$1 AND c.id=$2 LIMIT 1"#,
                repo::CAMPAIGN_JSON,
                repo::TEMPLATE_JSON,
                repo::TEMPLATE_JOIN
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Campaign not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn update(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(d): Json<UpdateCampaign>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Node: recipients/segmentFilter set only when truthy;
    // templateId/content/scheduledAt set when !== undefined
    // (explicit null clears).
    let recipients = d.recipients.filter(js_truthy).map(|v| v.to_string());
    let segment = d.segment_filter.filter(js_truthy).map(|v| v.to_string());
    let (tpl_set, tpl_val) = match d.template_id {
        Some(v) => (true, v),
        None => (false, None),
    };
    let (content_set, content_val) = match d.content {
        Some(v) => (true, v),
        None => (false, None),
    };
    let (sched_set, sched_val) = match d.scheduled_at {
        Some(v) => (true, v),
        None => (false, None),
    };
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let cur: Option<(String,)> = sqlx::query_as(
                r#"SELECT c.id FROM "EmailCampaign" c WHERE c.tenant_id=$1 AND c.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if cur.is_none() {
                return Err(ApiError::not_found("Campaign not found"));
            }
            if let Some(tid) = tpl_val.as_deref().filter(|x| !x.is_empty()) {
                repo::assert_template(conn, t, tid).await?;
            }
            let sql = format!(
                r#"UPDATE "EmailCampaign" AS c SET name=COALESCE($3,name),subject=COALESCE($4,subject),"templateId"=CASE WHEN $5 THEN $6 ELSE "templateId" END,content=CASE WHEN $7 THEN $8 ELSE content END,recipients=COALESCE($9::jsonb,recipients),"segmentFilter"=COALESCE($10::jsonb,"segmentFilter"),"scheduledAt"=CASE WHEN $11 THEN ($12::timestamptz AT TIME ZONE 'UTC') ELSE "scheduledAt" END,"updatedAt"=(now() AT TIME ZONE 'UTC') WHERE c.tenant_id=$1 AND c.id=$2 RETURNING {} AS j"#,
                repo::CAMPAIGN_JSON
            );
            let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(&id)
                .bind(d.name)
                .bind(d.subject)
                .bind(tpl_set)
                .bind(tpl_val)
                .bind(content_set)
                .bind(content_val)
                .bind(recipients)
                .bind(segment)
                .bind(sched_set)
                .bind(sched_val)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            r.map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Campaign not found"))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn remove(
    State(s): State<CampaignsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            let cur: Option<(String,)> = sqlx::query_as(
                r#"SELECT c.status::text FROM "EmailCampaign" c WHERE c.tenant_id=$1 AND c.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let status = cur
                .map(|x| x.0)
                .ok_or_else(|| ApiError::not_found("Campaign not found"))?;
            if status != "draft" {
                return Err(ApiError::bad("Only draft campaigns can be deleted"));
            }
            sqlx::query(r#"DELETE FROM "EmailCampaign" AS c WHERE c.tenant_id=$1 AND c.id=$2"#)
                .bind(t)
                .bind(&id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    // Node service returns void.
    Ok(Json(Value::Null))
}

/// 501 leg: EmailQueueService.send enqueue per recipient (claim/
/// finalize SQL exists in Node send repo; not run here so the
/// campaign is never stranded in 'sending' without a queue).
pub async fn send(Path(_id): Path<String>) -> HandlerResult {
    Err(ApiError::not_implemented(
        "campaigns send: email-queue enqueue leg",
    ))
}
/// 501 leg: EmailQueueService.send test-email enqueue.
pub async fn send_test(Path(_id): Path<String>) -> HandlerResult {
    Err(ApiError::not_implemented(
        "campaigns sendTest: email-queue enqueue leg",
    ))
}
