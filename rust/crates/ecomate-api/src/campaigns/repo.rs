//! Campaign SQL (Node campaigns-drizzle.repository.ts +
//! campaigns-send-drizzle.repository.ts). JSONB passthrough,
//! TIMESTAMP(3) via AT TIME ZONE 'UTC', status enum ::text out /
//! ::"CampaignStatus" in (invalid status errors, Node parity).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e, "campaigns query failed");
    ApiError(HttpError::internal())
}
/// EmailTemplate row shape (alias t), Prisma model order.
pub(super) const TEMPLATE_JSON: &str = r#"jsonb_build_object(
 'tenantId',t.tenant_id,'id',t.id,'name',t.name,'subject',t.subject,'body',t.body,
 'variables',t.variables,'isActive',t."isActive",
 'createdAt',(t."createdAt" AT TIME ZONE 'UTC'),'updatedAt',(t."updatedAt" AT TIME ZONE 'UTC'))"#;
/// EmailCampaign row shape (alias c), Prisma model order.
pub(super) const CAMPAIGN_JSON: &str = r#"jsonb_build_object(
 'tenantId',c.tenant_id,'id',c.id,'name',c.name,'subject',c.subject,
 'templateId',c."templateId",'content',c.content,'recipients',c.recipients,
 'segmentFilter',c."segmentFilter",
 'scheduledAt',(c."scheduledAt" AT TIME ZONE 'UTC'),'sentAt',(c."sentAt" AT TIME ZONE 'UTC'),
 'status',c.status::text,'totalSent',c."totalSent",'totalFailed',c."totalFailed",
 'createdBy',c."createdBy",
 'createdAt',(c."createdAt" AT TIME ZONE 'UTC'),'updatedAt',(c."updatedAt" AT TIME ZONE 'UTC'))"#;
pub(super) const TEMPLATE_JOIN: &str =
    r#"LEFT JOIN "EmailTemplate" t ON t.tenant_id=$1 AND t.id=c."templateId""#;
pub(super) async fn assert_template(
    conn: &mut PgConnection,
    t: Uuid,
    template_id: &str,
) -> Result<(), ApiError> {
    #[allow(clippy::type_complexity)]
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT t.id FROM "EmailTemplate" t WHERE t.tenant_id=$1 AND t.id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(template_id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    if r.is_none() {
        return Err(ApiError::not_found("Template not found"));
    }
    Ok(())
}
pub(super) fn meta(total: i64, page: i64, per: i64) -> Value {
    json!({"total":total,"page":page,"perPage":per,"totalPages":(total+per-1)/per})
}

use super::send::{CampaignSendRow, Prepared, TemplateContent, prepare};

async fn send_row(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    for_update: bool,
) -> Result<CampaignSendRow, ApiError> {
    let sql = format!(
        r#"SELECT c.status::text, c.subject, c."templateId", c.content, c.recipients
           FROM "EmailCampaign" c WHERE c.tenant_id=$1 AND c.id=$2{}"#,
        if for_update { " FOR UPDATE" } else { "" }
    );
    #[allow(clippy::type_complexity)]
    let r: Option<(
        String,
        String,
        Option<String>,
        Option<String>,
        Option<Value>,
    )> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    let (status, subject, template_id, content, recipients) =
        r.ok_or_else(|| ApiError::not_found("Campaign not found"))?;
    Ok(CampaignSendRow {
        status,
        subject,
        template_id,
        content,
        // SQL NULL and JSON null both surface as Node `null`.
        recipients: recipients.unwrap_or(Value::Null),
    })
}

async fn send_template(
    conn: &mut PgConnection,
    t: Uuid,
    row: &CampaignSendRow,
) -> Result<Option<TemplateContent>, ApiError> {
    // Node: template read only when templateId is truthy, and a
    // missing row is a 404 before any validation/flip.
    let Some(tid) = row.template_id.as_deref().filter(|x| !x.is_empty()) else {
        return Ok(None);
    };
    #[allow(clippy::type_complexity)]
    let r: Option<(String, String)> =
        sqlx::query_as(r#"SELECT subject, body FROM "EmailTemplate" WHERE tenant_id=$1 AND id=$2"#)
            .bind(t)
            .bind(tid)
            .fetch_optional(conn)
            .await
            .map_err(db_err)?;
    r.map(|(subject, body)| Some(TemplateContent { subject, body }))
        .ok_or_else(|| ApiError::not_found("Template not found"))
}

/// Claim tx (Node claimForSend): row lock, template read,
/// prepare() validation, conditional draft/scheduled -> sending
/// flip — exactly one sender claims.
pub(super) async fn claim_for_send(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<Prepared, ApiError> {
    let row = send_row(conn, t, id, true).await?;
    let template = send_template(conn, t, &row).await?;
    let prepared = prepare(row, template.as_ref())?;
    let claimed: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "EmailCampaign" SET status='sending'::"CampaignStatus",
             "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE tenant_id=$1 AND id=$2
             AND status IN ('draft'::"CampaignStatus", 'scheduled'::"CampaignStatus")
           RETURNING id"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    if claimed.is_none() {
        return Err(ApiError::bad("Campaign must be draft or scheduled to send"));
    }
    Ok(prepared)
}

/// sendTest content read (Node sendTestContent, one read tx).
pub(super) async fn send_test_content(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
) -> Result<(CampaignSendRow, Option<TemplateContent>), ApiError> {
    let row = send_row(conn, t, id, false).await?;
    let template = send_template(conn, t, &row).await?;
    Ok((row, template))
}

/// Finalize out of `sending` only (Node finalizeSend); `None` =
/// the row was moved by another actor and is never overwritten.
/// `sentAt` stamps only on the `sent` transition.
pub(super) async fn finalize_send(
    conn: &mut PgConnection,
    t: Uuid,
    id: &str,
    status: &str,
    total_sent: i32,
    total_failed: i32,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"UPDATE "EmailCampaign" AS c
           SET status=$3::"CampaignStatus", "totalSent"=$4, "totalFailed"=$5,
               "sentAt"=CASE WHEN $3::text='sent'
                             THEN (now() AT TIME ZONE 'UTC') ELSE "sentAt" END,
               "updatedAt"=(now() AT TIME ZONE 'UTC')
           WHERE c.tenant_id=$1 AND c.id=$2 AND c.status='sending'::"CampaignStatus"
           RETURNING {} AS j"#,
        CAMPAIGN_JSON
    );
    #[allow(clippy::type_complexity)]
    let r: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(id)
        .bind(status)
        .bind(total_sent)
        .bind(total_failed)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}
