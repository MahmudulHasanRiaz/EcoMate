//! Marketing campaigns tree. Node: `analytics-marketing.service.ts`
//! getCampaigns/buildCampaignTree.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

use super::cohort::fetch_consumptions;
use super::context::{number, resolve};
use super::dto::{ApiError, FilterQuery, HandlerResult, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::handlers_marketing_summary::{ATTRIBUTION_MISMATCH_STATEMENT, meta};
use super::metric::marketing_period_cost;
use super::repo::{dec, dec_opt, epoch_ms, int, text, ts};
use crate::tenant_middleware::TenantContext;

#[derive(Default, Clone)]
struct Insights {
    spend: Decimal,
    impressions: i64,
    clicks: i64,
    purchases: i64,
    purchase_value: Decimal,
}
impl Insights {
    fn json(&self) -> Value {
        json!({
            "spend": number(self.spend), "impressions": self.impressions,
            "clicks": self.clicks, "purchases": self.purchases,
            "purchaseValue": number(self.purchase_value),
        })
    }
}

/// GET /api/business-analytics/marketing/campaigns
pub async fn marketing_campaigns(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (start, end) = (ctx.range.start_ms, ctx.range.end_ms);
    let payload = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            let mut insight_maps: Vec<HashMap<String, Insights>> = Vec::new();
            for (table, col) in [
                ("MarketingCampaignInsight", "campaignId"),
                ("MarketingAdSetInsight", "adSetId"),
                ("MarketingAdInsight", "adId"),
            ] {
                let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT ins.\"{col}\" AS k, ins.spend::text AS spend, ins.impressions, \
                     ins.clicks, ins.purchases, ins.\"purchaseValue\"::text AS pv \
                     FROM \"{table}\" ins WHERE ins.tenant_id = $1::uuid \
                     AND ins.date >= ($2::timestamptz AT TIME ZONE 'UTC') \
                     AND ins.date <= ($3::timestamptz AT TIME ZONE 'UTC')"
                )))
                .bind(tenant_id)
                .bind(ts(start))
                .bind(ts(end))
                .fetch_all(&mut *conn)
                .await?;
                let mut map: HashMap<String, Insights> = HashMap::new();
                for r in &rows {
                    if let Some(k) = text(r, "k") {
                        let e = map.entry(k).or_default();
                        e.spend += dec(r, "spend");
                        e.impressions += int(r, "impressions");
                        e.clicks += int(r, "clicks");
                        e.purchases += int(r, "purchases");
                        e.purchase_value += dec_opt(r, "pv").unwrap_or_default();
                    }
                }
                insight_maps.push(map);
            }
            let attr_rows = sqlx::query(
                "SELECT oa.\"campaignId\" AS camp, oa.\"adSetId\" AS aset, oa.\"adId\" AS ad, \
                 o.total::text AS total FROM \"OrderAttribution\" oa \
                 JOIN \"Order\" o ON o.id = oa.\"orderId\" AND o.tenant_id = $1::uuid \
                 WHERE oa.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
                 AND o.\"createdAt\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
                 AND o.\"createdAt\" <= ($3::timestamptz AT TIME ZONE 'UTC')",
            )
            .bind(tenant_id)
            .bind(ts(start))
            .bind(ts(end))
            .fetch_all(&mut *conn)
            .await?;
            let consumptions = fetch_consumptions(conn, tenant_id, start, end).await?;
            // per-campaign dated/undated consumption detail
            let cons_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT mc.\"campaignId\" AS camp, mc.\"calculatedCost\"::text AS cost, \
                 {} AS spend_ms FROM \"MarketingConsumption\" mc \
                 WHERE mc.tenant_id = $1::uuid AND (mc.\"spendDate\" IS NULL \
                 OR (mc.\"spendDate\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
                 AND mc.\"spendDate\" <= ($3::timestamptz AT TIME ZONE 'UTC')))",
                epoch_ms("mc.\"spendDate\"")
            )))
            .bind(tenant_id)
            .bind(ts(start))
            .bind(ts(end))
            .fetch_all(&mut *conn)
            .await?;
            let mut campaign_ids: Vec<String> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            let mut push_id = |id: Option<String>, ids: &mut Vec<String>| {
                if let Some(id) = id
                    && seen.insert(id.clone())
                {
                    ids.push(id);
                }
            };
            for k in insight_maps[0].keys() {
                push_id(Some(k.clone()), &mut campaign_ids);
            }
            for r in &attr_rows {
                push_id(text(r, "camp"), &mut campaign_ids);
            }
            for r in &cons_rows {
                push_id(text(r, "camp"), &mut campaign_ids);
            }
            let mut campaigns: Vec<Value> = Vec::new();
            let mut ad_sets: Vec<Value> = Vec::new();
            let mut ads: Vec<Value> = Vec::new();
            if !campaign_ids.is_empty() {
                let rows = sqlx::query(
                    "SELECT mc.id, mc.name, mc.status, aa.id AS aa_id, aa.name AS aa_name, \
                     aa.currency AS aa_cur, conn.id AS conn_id, mp.slug::text AS mp_slug, \
                     mp.name AS mp_name FROM \"MarketingCampaign\" mc \
                     LEFT JOIN \"AdAccount\" aa ON aa.id = mc.\"adAccountId\" AND aa.tenant_id = $1::uuid \
                     LEFT JOIN \"MarketingConnection\" conn ON conn.id = aa.\"connectionId\" AND conn.tenant_id = $1::uuid \
                     LEFT JOIN \"MarketingPlatform\" mp ON mp.id = conn.\"platformId\" \
                     WHERE mc.tenant_id = $1::uuid AND mc.id = ANY($2)",
                )
                .bind(tenant_id)
                .bind(&campaign_ids)
                .fetch_all(&mut *conn)
                .await?;
                for r in &rows {
                    campaigns.push(json!({
                        "id": text(r, "id"), "name": text(r, "name"), "status": text(r, "status"),
                        "adAccount": text(r, "aa_id").map(|id| json!({
                            "id": id, "name": text(r, "aa_name"), "currency": text(r, "aa_cur"),
                        })),
                        "platform": text(r, "mp_slug").map(|slug| json!({
                            "slug": slug, "name": text(r, "mp_name"),
                        })),
                    }));
                }
                let set_rows = sqlx::query(
                    "SELECT mas.id, mas.\"campaignId\" AS camp, mas.name, mas.status \
                     FROM \"MarketingAdSet\" mas \
                     WHERE mas.tenant_id = $1::uuid AND mas.\"campaignId\" = ANY($2)",
                )
                .bind(tenant_id)
                .bind(&campaign_ids)
                .fetch_all(&mut *conn)
                .await?;
                let set_ids: Vec<String> =
                    set_rows.iter().filter_map(|r| text(r, "id")).collect();
                for r in &set_rows {
                    ad_sets.push(json!({
                        "id": text(r, "id"), "campaignId": text(r, "camp"),
                        "name": text(r, "name"), "status": text(r, "status"),
                    }));
                }
                if !set_ids.is_empty() {
                    let ad_rows = sqlx::query(
                        "SELECT ma.id, ma.\"adSetId\" AS aset, ma.name, ma.status \
                         FROM \"MarketingAd\" ma \
                         WHERE ma.tenant_id = $1::uuid AND ma.\"adSetId\" = ANY($2)",
                    )
                    .bind(tenant_id)
                    .bind(&set_ids)
                    .fetch_all(&mut *conn)
                    .await?;
                    for r in &ad_rows {
                        ads.push(json!({
                            "id": text(r, "id"), "adSetId": text(r, "aset"),
                            "name": text(r, "name"), "status": text(r, "status"),
                        }));
                    }
                }
            }
            let attributions: Vec<Value> = attr_rows
                .iter()
                .map(|r| {
                    json!({
                        "campaignId": text(r, "camp"), "adSetId": text(r, "aset"),
                        "adId": text(r, "ad"), "total": text(r, "total"),
                    })
                })
                .collect();
            let cons_detail: Vec<Value> = cons_rows
                .iter()
                .map(|r| {
                    json!({
                        "campaignId": text(r, "camp"), "cost": text(r, "cost"),
                        "spendMs": r.try_get::<Option<i64>, _>("spend_ms").ok().flatten(),
                    })
                })
                .collect();
            Ok::<_, ApiError>((
                insight_maps,
                attributions,
                consumptions,
                cons_detail,
                campaigns,
                ad_sets,
                ads,
            ))
        })
    })
    .await?;
    let (insight_maps, attributions, consumptions, cons_detail, campaigns, ad_sets, ads) = payload;
    let cost = marketing_period_cost(&consumptions, start, end);
    let mut pnl_by_campaign: HashMap<String, Decimal> = HashMap::new();
    let mut undated_by_campaign: HashMap<String, (Decimal, i64)> = HashMap::new();
    for c in &cons_detail {
        let Some(camp) = c["campaignId"].as_str() else {
            continue;
        };
        let amount: Decimal = c["cost"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or_default();
        if c["spendMs"].is_number() {
            *pnl_by_campaign.entry(camp.to_string()).or_default() += amount;
        } else {
            let e = undated_by_campaign.entry(camp.to_string()).or_default();
            e.0 += amount;
            e.1 += 1;
        }
    }
    let store = |key: &str| -> HashMap<String, (i64, Decimal)> {
        let mut map: HashMap<String, (i64, Decimal)> = HashMap::new();
        for a in &attributions {
            if let Some(id) = a[key].as_str() {
                let e = map.entry(id.to_string()).or_default();
                e.0 += 1;
                e.1 += a["total"]
                    .as_str()
                    .and_then(|s| s.parse::<Decimal>().ok())
                    .unwrap_or_default();
            }
        }
        map
    };
    let store_camp = store("campaignId");
    let store_set = store("adSetId");
    let store_ad = store("adId");
    let store_json = |map: &HashMap<String, (i64, Decimal)>, id: &str| {
        let (orders, revenue) = map.get(id).copied().unwrap_or((0, Decimal::ZERO));
        json!({"orders": orders, "revenue": number(revenue)})
    };
    let mut nodes: Vec<(Decimal, Value)> = campaigns
        .iter()
        .map(|c| {
            let id = c["id"].as_str().unwrap_or("").to_string();
            let insights = insight_maps[0].get(&id).cloned().unwrap_or_default();
            let spend = insights.spend;
            let sets: Vec<Value> = ad_sets
                .iter()
                .filter(|s| s["campaignId"].as_str() == Some(id.as_str()))
                .map(|s| {
                    let sid = s["id"].as_str().unwrap_or("");
                    json!({
                        "adSetId": sid, "name": s["name"], "status": s["status"],
                        "insights": insight_maps[1].get(sid).cloned().unwrap_or_default().json(),
                        "store": store_json(&store_set, sid),
                        "ads": ads.iter()
                            .filter(|a| a["adSetId"].as_str() == Some(sid))
                            .map(|a| {
                                let aid = a["id"].as_str().unwrap_or("");
                                json!({
                                    "adId": aid, "name": a["name"], "status": a["status"],
                                    "insights": insight_maps[2].get(aid).cloned().unwrap_or_default().json(),
                                    "store": store_json(&store_ad, aid),
                                })
                            })
                            .collect::<Vec<_>>(),
                    })
                })
                .collect();
            let (und_amount, und_rows) = undated_by_campaign
                .get(&id)
                .copied()
                .unwrap_or((Decimal::ZERO, 0));
            (
                spend,
                json!({
                    "campaignId": id, "name": c["name"], "status": c["status"],
                    "adAccount": c["adAccount"], "platform": c["platform"],
                    "insights": insights.json(),
                    "insightsDateBasis": "insight date (recorded platform snapshot)",
                    "store": store_json(&store_camp, &id),
                    "storeDateBasis": "Order.createdAt — attribution intake basis, not recognition",
                    "pnlCost": number(pnl_by_campaign.get(&id).copied().unwrap_or_default()),
                    "pnlDateBasis": "spendDate only",
                    "undatedCost": {"amount": number(und_amount), "rows": und_rows},
                    "adSets": sets,
                }),
            )
        })
        .collect();
    nodes.sort_by_key(|a| std::cmp::Reverse(a.0));
    let data = json!({
        "campaigns": nodes.into_iter().map(|(_, n)| n).collect::<Vec<_>>(),
        "disclosure": ATTRIBUTION_MISMATCH_STATEMENT,
    });
    respond(data, meta(&ctx, &q, &cost))
}
