//! Sync entity/insight appliers (wave 26): Node campaignData/
//! adSetData/adData + applyInsights/applyLevelInsights upserts.
//! Existing rows matched tenant-wide by provider id (Node one());
//! parent FK set on insert only (Node update payloads omit it).

use std::collections::HashMap;

use ecomate_db::with_tenant;
use ecomate_integrations::outbound::marketing_sync::{
    SyncAd, SyncAdSet, SyncCampaign, SyncInsight,
};
use rust_decimal::Decimal;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{MarketingState, rw};
use super::handlers_sync::Account;
use super::repo;

fn archived(status: &str) -> bool {
    matches!(status, "ARCHIVED" | "DELETED")
}
/// Campaign upserts + deleted-from-provider marking (one tx).
pub(super) async fn apply_campaigns(
    s: &MarketingState,
    t: Uuid,
    acct: &Account,
    rows: &[SyncCampaign],
) -> Result<(HashMap<String, Uuid>, i64, i64), ApiError> {
    let rows = rows.to_vec();
    let acct_id = acct.id;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let (mut map, mut imported, mut updated) = (HashMap::new(), 0i64, 0i64);
            for c in &rows {
                let existing: Option<(Uuid,)> = sqlx::query_as(
                    "SELECT id FROM \"MarketingCampaign\" \
                     WHERE tenant_id=$1::uuid AND \"providerCampaignId\"=$2 LIMIT 1",
                )
                .bind(t)
                .bind(&c.provider_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let id = match existing {
                    Some((id,)) => {
                        updated += 1;
                        sqlx::query(
                            "UPDATE \"MarketingCampaign\" SET name=$3, objective=$4, \
                             \"buyingType\"=$5, status=$6, \"effectiveStatus\"=$7, \
                             \"dailyBudget\"=$8::numeric, \"lifetimeBudget\"=$9::numeric, \
                             \"createdTime\"=$10::timestamptz, \"updatedTime\"=$11::timestamptz, \
                             \"isArchived\"=$12, \"deletedFromProvider\"=$13, \
                             \"lastSyncedAt\"=now(), \"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t).bind(id).bind(&c.name).bind(c.objective.as_deref())
                        .bind(c.buying_type.as_deref()).bind(&c.status)
                        .bind(c.effective_status.as_deref()).bind(c.daily_budget.as_deref())
                        .bind(c.lifetime_budget.as_deref()).bind(c.created_time.as_deref())
                        .bind(c.updated_time.as_deref()).bind(archived(&c.status))
                        .bind(c.status == "DELETED")
                        .execute(&mut *conn).await.map_err(repo::db_err)?;
                        id
                    }
                    None => {
                        imported += 1;
                        let id = Uuid::new_v4();
                        sqlx::query(
                            "INSERT INTO \"MarketingCampaign\" (id, tenant_id, \"adAccountId\", \
                             \"providerCampaignId\", name, objective, \"buyingType\", status, \
                             \"effectiveStatus\", \"dailyBudget\", \"lifetimeBudget\", \
                             \"createdTime\", \"updatedTime\", \"isArchived\", \
                             \"deletedFromProvider\", \"lastSyncedAt\", \"createdAt\", \"updatedAt\") \
                             VALUES ($2, $1::uuid, $3, $4, $5, $6, $7, $8, $9, $10::numeric, \
                             $11::numeric, $12::timestamptz, $13::timestamptz, $14, $15, \
                             now(), now(), now())",
                        )
                        .bind(t).bind(id).bind(acct_id).bind(&c.provider_id).bind(&c.name)
                        .bind(c.objective.as_deref()).bind(c.buying_type.as_deref())
                        .bind(&c.status).bind(c.effective_status.as_deref())
                        .bind(c.daily_budget.as_deref()).bind(c.lifetime_budget.as_deref())
                        .bind(c.created_time.as_deref()).bind(c.updated_time.as_deref())
                        .bind(archived(&c.status)).bind(c.status == "DELETED")
                        .execute(&mut *conn).await.map_err(repo::db_err)?;
                        id
                    }
                };
                map.insert(c.provider_id.clone(), id);
            }
            // Mark deleted from provider (manual_ exempt, Node).
            let seen: Vec<String> = rows.iter().map(|c| c.provider_id.clone()).collect();
            sqlx::query(
                "UPDATE \"MarketingCampaign\" SET \"deletedFromProvider\"=true, \
                 \"isArchived\"=true, \"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND \"adAccountId\"=$2 \
                   AND \"deletedFromProvider\"=false \
                   AND \"providerCampaignId\" NOT LIKE '%manual\\_%' \
                   AND NOT (\"providerCampaignId\" = ANY($3))",
            )
            .bind(t)
            .bind(acct_id)
            .bind(&seen)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((map, imported, updated))
        })
    })
    .await
}

/// Ad-set upserts; parent campaign must be in this sync's map.
pub(super) async fn apply_ad_sets(
    s: &MarketingState,
    t: Uuid,
    campaign_map: &HashMap<String, Uuid>,
    rows: &[SyncAdSet],
) -> Result<(HashMap<String, Uuid>, i64, i64), ApiError> {
    let rows = rows.to_vec();
    let campaign_map = campaign_map.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let (mut map, mut imported, mut updated) = (HashMap::new(), 0i64, 0i64);
            for x in &rows {
                let Some(campaign_id) = campaign_map.get(&x.provider_campaign_id) else {
                    continue;
                };
                let existing: Option<(Uuid,)> = sqlx::query_as(
                    "SELECT id FROM \"MarketingAdSet\" \
                     WHERE tenant_id=$1::uuid AND \"providerAdSetId\"=$2 LIMIT 1",
                )
                .bind(t).bind(&x.provider_id)
                .fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
                let id = match existing {
                    Some((id,)) => {
                        updated += 1;
                        sqlx::query(
                            "UPDATE \"MarketingAdSet\" SET name=$3, status=$4, \
                             \"optimizationGoal\"=$5, \"billingEvent\"=$6, \"bidStrategy\"=$7, \
                             budget=$8::numeric, \"startTime\"=$9::timestamptz, \
                             \"endTime\"=$10::timestamptz, \"isArchived\"=$11, \
                             \"deletedFromProvider\"=$12, \"lastSyncedAt\"=now(), \"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t).bind(id).bind(&x.name).bind(&x.status)
                        .bind(x.optimization_goal.as_deref()).bind(x.billing_event.as_deref())
                        .bind(x.bid_strategy.as_deref()).bind(x.budget.as_deref())
                        .bind(x.start_time.as_deref()).bind(x.end_time.as_deref())
                        .bind(archived(&x.status)).bind(x.status == "DELETED")
                        .execute(&mut *conn).await.map_err(repo::db_err)?;
                        id
                    }
                    None => {
                        imported += 1;
                        let id = Uuid::new_v4();
                        sqlx::query(
                            "INSERT INTO \"MarketingAdSet\" (id, tenant_id, \"campaignId\", \
                             \"providerAdSetId\", name, status, \"optimizationGoal\", \
                             \"billingEvent\", \"bidStrategy\", budget, \"startTime\", \"endTime\", \
                             \"isArchived\", \"deletedFromProvider\", \"lastSyncedAt\", \
                             \"createdAt\", \"updatedAt\") VALUES ($2, $1::uuid, $3, $4, $5, $6, \
                             $7, $8, $9, $10::numeric, $11::timestamptz, $12::timestamptz, \
                             $13, $14, now(), now(), now())",
                        )
                        .bind(t).bind(id).bind(campaign_id).bind(&x.provider_id).bind(&x.name)
                        .bind(&x.status).bind(x.optimization_goal.as_deref())
                        .bind(x.billing_event.as_deref()).bind(x.bid_strategy.as_deref())
                        .bind(x.budget.as_deref()).bind(x.start_time.as_deref())
                        .bind(x.end_time.as_deref()).bind(archived(&x.status))
                        .bind(x.status == "DELETED")
                        .execute(&mut *conn).await.map_err(repo::db_err)?;
                        id
                    }
                };
                map.insert(x.provider_id.clone(), id);
            }
            Ok::<_, ApiError>((map, imported, updated))
        })
    })
    .await
}

/// Ad upserts; parent ad set must be in this sync's map.
pub(super) async fn apply_ads(
    s: &MarketingState,
    t: Uuid,
    ad_set_map: &HashMap<String, Uuid>,
    rows: &[SyncAd],
) -> Result<(HashMap<String, Uuid>, i64, i64), ApiError> {
    let rows = rows.to_vec();
    let ad_set_map = ad_set_map.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let (mut map, mut imported, mut updated) = (HashMap::new(), 0i64, 0i64);
            for x in &rows {
                let Some(ad_set_id) = ad_set_map.get(&x.provider_ad_set_id) else {
                    continue;
                };
                let existing: Option<(Uuid,)> = sqlx::query_as(
                    "SELECT id FROM \"MarketingAd\" \
                     WHERE tenant_id=$1::uuid AND \"providerAdId\"=$2 LIMIT 1",
                )
                .bind(t)
                .bind(&x.provider_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let id = match existing {
                    Some((id,)) => {
                        updated += 1;
                        sqlx::query(
                            "UPDATE \"MarketingAd\" SET name=$3, status=$4, \"isArchived\"=$5, \
                             \"deletedFromProvider\"=$6, \"lastSyncedAt\"=now(), \
                             \"creativeId\"=$7, \"creativeName\"=$8, \"landingUrl\"=$9, \
                             \"updatedAt\"=now() WHERE tenant_id=$1::uuid AND id=$2",
                        )
                        .bind(t)
                        .bind(id)
                        .bind(&x.name)
                        .bind(&x.status)
                        .bind(archived(&x.status))
                        .bind(x.status == "DELETED")
                        .bind(x.creative_id.as_deref())
                        .bind(x.creative_name.as_deref())
                        .bind(x.landing_url.as_deref())
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        id
                    }
                    None => {
                        imported += 1;
                        let id = Uuid::new_v4();
                        sqlx::query(
                            "INSERT INTO \"MarketingAd\" (id, tenant_id, \"adSetId\", \
                             \"providerAdId\", name, status, \"isArchived\", \
                             \"deletedFromProvider\", \"lastSyncedAt\", \"creativeId\", \
                             \"creativeName\", \"landingUrl\", \"createdAt\", \"updatedAt\") \
                             VALUES ($2, $1::uuid, $3, $4, $5, $6, $7, $8, now(), $9, $10, \
                             $11, now(), now())",
                        )
                        .bind(t)
                        .bind(id)
                        .bind(ad_set_id)
                        .bind(&x.provider_id)
                        .bind(&x.name)
                        .bind(&x.status)
                        .bind(archived(&x.status))
                        .bind(x.status == "DELETED")
                        .bind(x.creative_id.as_deref())
                        .bind(x.creative_name.as_deref())
                        .bind(x.landing_url.as_deref())
                        .execute(&mut *conn)
                        .await
                        .map_err(repo::db_err)?;
                        id
                    }
                };
                map.insert(x.provider_id.clone(), id);
            }
            Ok::<_, ApiError>((map, imported, updated))
        })
    })
    .await
}

/// Insight upserts for one level (whitelisted table/fk).
pub(super) async fn apply_insights(
    s: &MarketingState,
    t: Uuid,
    table: &'static str,
    fk: &'static str,
    entity_map: &HashMap<String, Uuid>,
    rows: &[SyncInsight],
) -> Result<Vec<(Uuid, String, Decimal)>, ApiError> {
    let rows = rows.to_vec();
    let entity_map = entity_map.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let sql = format!(
                "INSERT INTO \"{table}\" (id, tenant_id, \"{fk}\", date, impressions, \
                 reach, clicks, cpc, cpm, ctr, spend, purchases, \"purchaseValue\", roas, \
                 frequency, \"syncedAt\") VALUES (gen_random_uuid(), $1::uuid, $2, \
                 $3::date, $4, $5, $6, $7::numeric, $8::numeric, $9::numeric, \
                 $10::numeric, $11, $12::numeric, $13::numeric, $14::numeric, now()) \
                 ON CONFLICT (\"{fk}\", date) DO UPDATE SET impressions=$4, reach=$5, \
                 clicks=$6, cpc=$7::numeric, cpm=$8::numeric, ctr=$9::numeric, \
                 spend=$10::numeric, purchases=$11, \"purchaseValue\"=$12::numeric, \
                 roas=$13::numeric, frequency=$14::numeric, \"syncedAt\"=now()"
            );
            let mut spend_entries = Vec::new();
            for r in &rows {
                let Some(entity_id) = entity_map.get(&r.entity_id) else {
                    continue;
                };
                if r.date.len() != 10 {
                    continue;
                }
                sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(entity_id)
                    .bind(&r.date)
                    .bind(r.impressions)
                    .bind(r.reach)
                    .bind(r.clicks)
                    .bind(r.cpc.as_deref())
                    .bind(r.cpm.as_deref())
                    .bind(r.ctr.as_deref())
                    .bind(&r.spend)
                    .bind(r.purchases)
                    .bind(r.purchase_value.as_deref())
                    .bind(r.roas.as_deref())
                    .bind(r.frequency.as_deref())
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                let spend: Decimal = r.spend.parse().unwrap_or(Decimal::ZERO);
                if spend > Decimal::ZERO {
                    spend_entries.push((*entity_id, r.date.clone(), spend));
                }
            }
            Ok::<_, ApiError>(spend_entries)
        })
    })
    .await
}
