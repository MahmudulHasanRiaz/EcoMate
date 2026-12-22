//! Referral SQL (Node referrals-drizzle.repository.ts).
//! Money Decimal ::text trim_scale = Prisma.Decimal JSON; service
//! String()s totalReward/rewardAmount (already text here).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "referrals query failed");
    ApiError(HttpError::internal())
}

pub(super) const REFERRAL_JSON: &str = r#"jsonb_build_object(
 'tenantId',r.tenant_id,'id',r.id,'code',r.code,'referrerId',r."referrerId",
 'totalReferrals',r."totalReferrals",
 'totalReward',trim_scale(r."totalReward")::text,'isActive',r."isActive",
 'createdAt',to_char(r."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(r."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) const REWARD_JSON: &str = r#"jsonb_build_object(
 'tenantId',w.tenant_id,'id',w.id,'referralId',w."referralId",'type',w.type,
 'amount',trim_scale(w.amount)::text,'description',w.description,
 'givenAt',to_char(w."givenAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) const LEAD_JSON: &str = r#"jsonb_build_object(
 'tenantId',l.tenant_id,'id',l.id,'referralId',l."referralId",
 'phone',l.phone,'name',l.name,'status',l.status,'orderId',l."orderId",
 'rewardAmount',CASE WHEN l."rewardAmount" IS NULL THEN NULL
   ELSE trim_scale(l."rewardAmount")::text END,
 'rewardGiven',l."rewardGiven",
 'createdAt',to_char(l."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'updatedAt',to_char(l."updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

pub(super) const REFERRER_JSON: &str = r#"CASE WHEN u.id IS NULL THEN NULL ELSE
  jsonb_build_object('id',u.id,'firstName',u."firstName",
    'lastName',u."lastName",'email',u.email,'phoneNumber',u."phoneNumber") END"#;

pub(super) async fn settings_value(
    conn: &mut PgConnection,
    t: Uuid,
) -> Result<Option<String>, ApiError> {
    let r: Option<(String,)> = sqlx::query_as(
        r#"SELECT s.value FROM "SystemSetting" s
           WHERE s.tenant_id=$1::uuid AND s.key='referral_settings' LIMIT 1"#,
    )
    .bind(t)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(r.map(|x| x.0))
}

pub(super) async fn rewards_for(
    conn: &mut PgConnection,
    t: Uuid,
    referral_id: &str,
) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {REWARD_JSON} AS j FROM "ReferralReward" w
           WHERE w.tenant_id=$1::uuid AND w."referralId"=$2
           ORDER BY w."givenAt" DESC, w.id DESC LIMIT 20"#
    );
    let r: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(referral_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(r.into_iter().map(|x| x.0).collect())
}
