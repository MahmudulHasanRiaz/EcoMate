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
