//! Marketing ad-account/campaign handlers (split).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use ecomate_domain::marketing::{CampaignStatusFilter, campaign_status_filter};
use serde_json::json;
use uuid::Uuid;

use super::dto::{
    AddAdAccount, ApiError, HandlerResult, PageQuery, UpdateAdAccount, UpdateCampaign,
};
use super::handlers::{MarketingState, page_of, paged, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// GET /api/marketing/ad-accounts
pub async fn list_ad_accounts(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, pp) = page_of(&q)?;
    let include = q.include_inactive.as_deref() == Some("true")
        || q.include_disconnected.as_deref() == Some("true");
    let conn_id = q.connection_id.clone();
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::page(
                conn,
                t,
                "AdAccount",
                r#"AND ($2::boolean OR t."isActive") AND ($3::text IS NULL OR t."connectionId"::text=$3)"#,
                r#"t."createdAt" DESC"#,
                page,
                pp,
                &[Some(include.to_string()), conn_id],
            )
            .await
        })
    })
    .await?;
    // $2 binds as text ("true"/"false") via repo::page, so the
    // clause casts ::boolean explicitly — bare `text OR boolean`
    // has no operator and 500'd every ad-accounts list. Entity ids
    // are TEXT in DDL: compare ::text, never =$n::uuid (text=uuid
    // has no operator either). hasActivity enrichment omitted.
    Ok(paged(data, total, page, pp))
}

/// POST /api/marketing/ad-accounts
pub async fn add_ad_account(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<AddAdAccount>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let conn_id = uuid(&dto.connection_id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        if repo::one(conn, t, "MarketingConnection", conn_id).await?.is_none() {
            return Err(ApiError::not_found_msg("Connection not found"));
        }
        let id = Uuid::new_v4();
        sqlx::query(r#"INSERT INTO "AdAccount"
            (id, tenant_id, "connectionId", "providerAccountId", name, currency, timezone, status, "isActive", "createdAt", "updatedAt")
            VALUES ($1,$2::uuid,$3,$4,$5,COALESCE($6,'BDT'),$7,COALESCE($8,'ACTIVE'),true,now(),now())"#)
            .bind(id).bind(t).bind(conn_id).bind(&dto.provider_account_id).bind(&dto.name)
            .bind(dto.currency.as_deref()).bind(dto.timezone.as_deref()).bind(dto.status.as_deref())
            .execute(&mut *conn).await.map_err(repo::db_err)?;
        repo::one(conn, t, "AdAccount", id).await
    })).await?.ok_or_else(|| ApiError(HttpError::internal()))?;
    Ok(Json(row))
}

/// GET ad-account
pub async fn get_ad_account(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, "AdAccount", id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    Ok(Json(row))
}

/// PUT ad-account
pub async fn update_ad_account(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<UpdateAdAccount>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let n = sqlx::query(
                r#"UPDATE "AdAccount" SET name=COALESCE($3,name),
            status=COALESCE($4,status), "isActive"=COALESCE($5,"isActive"), "updatedAt"=now()
            WHERE tenant_id=$1::uuid AND id::text=$2"#,
            )
            .bind(t)
            .bind(id.to_string())
            .bind(dto.name.as_deref())
            .bind(dto.status.as_deref())
            .bind(dto.is_active)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if n.rows_affected() == 0 {
                return Err(ApiError::not_found_msg("Ad account not found"));
            }
            repo::one(conn, t, "AdAccount", id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    Ok(Json(row))
}

/// POST ad-account disconnect (never deletes).
pub async fn disconnect_ad_account(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let n = repo::exec(
                conn,
                r#"UPDATE "AdAccount" SET "isActive"=false, "updatedAt"=now()
            WHERE tenant_id=$1::uuid AND id::text=$2"#,
                t,
                id,
            )
            .await?;
            if n == 0 {
                return Err(ApiError::not_found_msg("Ad account not found"));
            }
            repo::one(conn, t, "AdAccount", id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    Ok(Json(
        json!({"success": true, "deleted": false, "disconnected": true, "adAccount": row}),
    ))
}

/// DELETE ad-account: delete only brand-new (no campaigns/funding/payments).
pub async fn remove_ad_account(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let out = with_tenant(&s.db, t, rw(), |conn| Box::pin(async move {
        if repo::one(conn, t, "AdAccount", id).await?.is_none() {
            return Err(ApiError::not_found_msg("Ad account not found"));
        }
        let (n,): (i64,) = sqlx::query_as(r#"SELECT
            (SELECT count(*) FROM "MarketingCampaign" WHERE tenant_id=$1::uuid AND "adAccountId"::text=$2)
          + (SELECT count(*) FROM "MarketingFundingEntry" WHERE tenant_id=$1::uuid AND "adAccountId"::text=$2)
          + (SELECT count(*) FROM "MarketingPayment" WHERE tenant_id=$1::uuid AND "adAccountId"::text=$2)"#)
            .bind(t).bind(id.to_string()).fetch_one(&mut *conn).await.map_err(repo::db_err)?;
        if n > 0 {
            repo::exec(conn, r#"UPDATE "AdAccount" SET "isActive"=false, "updatedAt"=now()
                WHERE tenant_id=$1::uuid AND id::text=$2"#, t, id).await?;
            let row = repo::one(conn, t, "AdAccount", id).await?;
            return Ok(json!({"success": true, "deleted": false, "disconnected": true, "adAccount": row}));
        }
        repo::exec(conn, r#"DELETE FROM "AdAccount" WHERE tenant_id=$1::uuid AND id::text=$2"#, t, id).await?;
        Ok(json!({"success": true, "deleted": true, "disconnected": false}))
    })).await?;
    Ok(Json(out))
}

/// GET /api/marketing/campaigns
pub async fn list_campaigns(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (page, pp) = page_of(&q)?;
    let kind = campaign_status_filter(q.status.as_deref());
    let status_clause = match kind {
        CampaignStatusFilter::Archived => r#"AND (t.status='ARCHIVED' OR t."isArchived")"#,
        CampaignStatusFilter::Deleted => r#"AND (t.status='DELETED' OR t."deletedFromProvider")"#,
        CampaignStatusFilter::Exact => "AND t.status::text=$4",
        CampaignStatusFilter::Any => "AND $4::text IS NULL",
    };
    let extra = format!(
        r#"AND ($2::text IS NULL OR t."adAccountId"::text=$2)
        AND ($3::text IS NULL OR t.name ILIKE '%' || $3 || '%') {status_clause}"#
    );
    let binds = vec![
        q.ad_account_id.clone(),
        q.search.clone(),
        if kind == CampaignStatusFilter::Exact {
            q.status.clone()
        } else {
            None
        },
    ];
    let (data, total) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::page(
                conn,
                t,
                "MarketingCampaign",
                &extra,
                r#"t."createdAt" DESC"#,
                page,
                pp,
                &binds,
            )
            .await
        })
    })
    .await?;
    Ok(paged(data, total, page, pp))
}

/// GET campaign (adSets/ads enrichment leg omitted — coverage).
pub async fn get_campaign(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, "MarketingCampaign", id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Campaign not found"))?;
    Ok(Json(row))
}

/// PUT campaign
pub async fn update_campaign(
    State(s): State<MarketingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<UpdateCampaign>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let n = sqlx::query(
                r#"UPDATE "MarketingCampaign" SET name=COALESCE($3,name),
            "isArchived"=COALESCE($4,"isArchived"), "updatedAt"=now()
            WHERE tenant_id=$1::uuid AND id::text=$2"#,
            )
            .bind(t)
            .bind(id.to_string())
            .bind(dto.name.as_deref())
            .bind(dto.is_archived)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if n.rows_affected() == 0 {
                return Err(ApiError::not_found_msg("Campaign not found"));
            }
            repo::one(conn, t, "MarketingCampaign", id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Campaign not found"))?;
    Ok(Json(row))
}
