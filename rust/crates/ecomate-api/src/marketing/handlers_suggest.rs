//! Suggestions/auto-assign, snapshot rebuild, Meta webhook
//! intake, analysis-sync named 501 (wave 23). Node evidence:
//! marketing-entities.service.ts (suggestProducts/
//! autoAssignProducts), marketing-snapshot.service.ts,
//! marketing-webhooks.controller.ts. Sync service + allocation
//! repository + constants were behind a GitHub 429 hard stop.
//! Webhook secrets are read from SystemSetting candidate keys
//! (exact WEBHOOK_*_SETTING values unverified), compared
//! constant-time / HMAC over the RAW body, fail-closed, and
//! never logged or returned. Sync enqueue after webhook intake
//! has no queue seam in MarketingState — named gap in coverage.

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::marketing::entity_level;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult, PageQuery};
use super::handlers::{MarketingState, ro, rw, tenant, uuid};
use super::handlers_money::round_dp;
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

fn normalize(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    let mut dash = false;
    for c in v.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    out
}

#[derive(Clone)]
struct Suggestion {
    product_id: String,
    product_name: String,
    confidence: f64,
    signal: &'static str,
}
impl Suggestion {
    fn json(&self) -> Value {
        json!({"productId": self.product_id, "productName": self.product_name,
               "confidence": self.confidence, "signal": self.signal})
    }
}

/// Node suggestProducts core (pure; confidence is a score, not money).
fn suggest(
    entity_name: &str,
    landing_url: Option<&str>,
    assigned: &HashSet<String>,
    products: &[(String, String, Option<String>)],
    mix_counts: &HashMap<String, i64>,
    mix_total: i64,
) -> Vec<Suggestion> {
    let mut map: HashMap<String, Suggestion> = HashMap::new();
    let mut consider =
        |p: &(String, String, Option<String>), confidence: f64, signal: &'static str| {
            if assigned.contains(&p.0) {
                return;
            }
            let better = map
                .get(&p.0)
                .map(|prev| confidence > prev.confidence)
                .unwrap_or(true);
            if better {
                map.insert(
                    p.0.clone(),
                    Suggestion {
                        product_id: p.0.clone(),
                        product_name: p.1.clone(),
                        confidence,
                        signal,
                    },
                );
            }
        };
    let landing = landing_url.unwrap_or_default().to_lowercase();
    let name_norm = normalize(entity_name);
    for p in products {
        let Some(slug) = p.2.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        if !landing.is_empty() && landing.contains(&slug.to_lowercase()) {
            consider(p, 0.95, "landing_url");
        } else if name_norm.contains(&normalize(slug))
            || (p.1.chars().count() >= 4 && name_norm.contains(&normalize(&p.1)))
        {
            consider(p, 0.8, "entity_name");
        }
    }
    if mix_total > 0 {
        let by_id: HashMap<&str, &(String, String, Option<String>)> =
            products.iter().map(|p| (p.0.as_str(), p)).collect();
        for (pid, count) in mix_counts {
            if let Some(p) = by_id.get(pid.as_str()) {
                let conf = ((*count as f64 / mix_total as f64) * 1000.0).round() / 1000.0;
                consider(p, conf, "attributed_orders");
            }
        }
    }
    let mut out: Vec<Suggestion> = map.into_values().collect();
    out.sort_by(|a, b| {
        b.confidence
            .partial_cmp(&a.confidence)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.product_id.cmp(&b.product_id))
    });
    out
}

async fn suggestions_for(
    s: &MarketingState,
    t: Uuid,
    id: Uuid,
    level: &'static str,
) -> Result<Vec<Suggestion>, ApiError> {
    let (table, fk, _, _, not_found) =
        entity_level(level).ok_or_else(|| ApiError::bad("Invalid level"))?;
    let attr_fk = match level {
        "campaign" => "campaignId",
        "adset" => "adSetId",
        _ => "adId",
    };
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let entity = repo::one(conn, t, table, id)
                .await?
                .ok_or_else(|| ApiError::not_found_msg(not_found))?;
            let name = entity
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let landing = entity
                .get("landingUrl")
                .and_then(Value::as_str)
                .map(str::to_string);
            let assigned_rows: Vec<(Uuid,)> = sqlx::query_as(sqlx::AssertSqlSafe(
                format!(
                    "SELECT \"productId\" FROM \"MarketingProductAssignment\" \
                     WHERE tenant_id=$1::uuid AND \"{fk}\"=$2"
                )
                .as_str(),
            ))
            .bind(t)
            .bind(id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let assigned: HashSet<String> = assigned_rows.iter().map(|r| r.0.to_string()).collect();
            let products: Vec<(Uuid, String, Option<String>)> =
                sqlx::query_as("SELECT id, name, slug FROM \"Product\" WHERE tenant_id=$1::uuid")
                    .bind(t)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            let products: Vec<(String, String, Option<String>)> = products
                .into_iter()
                .map(|(i, n, sl)| (i.to_string(), n, sl))
                .collect();
            // Attributed-order mix: only when >= 3 attributions.
            let (attr_count,): (i64,) = sqlx::query_as(sqlx::AssertSqlSafe(
                format!(
                    "SELECT count(*) FROM \"OrderAttribution\" \
                     WHERE tenant_id=$1::uuid AND \"{attr_fk}\"=$2"
                )
                .as_str(),
            ))
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut mix_counts: HashMap<String, i64> = HashMap::new();
            let mut mix_total = 0i64;
            if attr_count >= 3 {
                let items: Vec<(Option<Uuid>,)> = sqlx::query_as(sqlx::AssertSqlSafe(
                    format!(
                        "SELECT oi.\"productId\" FROM \"OrderItem\" oi \
                         JOIN \"OrderAttribution\" oa \
                           ON oa.\"orderId\"=oi.\"orderId\" \
                          AND oa.tenant_id=$1::uuid \
                         WHERE oi.tenant_id=$1::uuid AND oa.\"{attr_fk}\"=$2"
                    )
                    .as_str(),
                ))
                .bind(t)
                .bind(id)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                for (pid,) in items {
                    if let Some(pid) = pid {
                        *mix_counts.entry(pid.to_string()).or_default() += 1;
                        mix_total += 1;
                    }
                }
            }
            Ok::<_, ApiError>(suggest(
                &name,
                landing.as_deref(),
                &assigned,
                &products,
                &mix_counts,
                mix_total,
            ))
        })
    })
    .await
}

/// GET .../products/suggestions (campaign/adset/ad)
pub async fn suggestions(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
    level: &'static str,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let out = suggestions_for(&s, t, id, level).await?;
    Ok(Json(json!({
        "level": level, "entityId": id,
        "suggestions": out.iter().map(Suggestion::json).collect::<Vec<_>>(),
    })))
}

/// POST .../products/auto-assign — apply >= 0.9 as source=auto.
/// (Assignment confidence column unverified; not written.)
pub async fn auto_assign(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
    level: &'static str,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let all = suggestions_for(&s, t, id, level).await?;
    let applied: Vec<Suggestion> = all
        .iter()
        .filter(|x| x.confidence >= 0.9)
        .cloned()
        .collect();
    let (_, fk, _, _, _) = entity_level(level).ok_or_else(|| ApiError::bad("Invalid level"))?;
    let applied_ids: Vec<Uuid> = applied
        .iter()
        .filter_map(|x| x.product_id.parse().ok())
        .collect();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            for pid in &applied_ids {
                let sql = format!(
                    "INSERT INTO \"MarketingProductAssignment\" \
                     (id, tenant_id, \"{fk}\", \"productId\", source, \
                      \"createdAt\", \"updatedAt\") \
                     SELECT gen_random_uuid(), $1::uuid, $2, $3, 'auto', \
                            now(), now() \
                     WHERE NOT EXISTS (SELECT 1 FROM \
                       \"MarketingProductAssignment\" \
                       WHERE tenant_id=$1::uuid AND \"{fk}\"=$2 \
                         AND \"productId\"=$3)"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(id)
                    .bind(pid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({
        "applied": applied.iter().map(Suggestion::json).collect::<Vec<_>>(),
        "suggestions": all.iter().map(Suggestion::json).collect::<Vec<_>>(),
    })))
}

// ── Snapshot rebuild ────────────────────────────────────────────
fn parse_day(s: &str) -> Result<time::Date, ApiError> {
    let f = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]")
        .map_err(|_| ApiError::bad("Invalid date"))?;
    time::Date::parse(s, &f).map_err(|_| ApiError::bad("Invalid date"))
}
fn day_iso(d: time::Date) -> String {
    format!(
        "{:04}-{:02}-{:02}T00:00:00.000Z",
        d.year(),
        u8::from(d.month()),
        d.day()
    )
}

/// POST /api/marketing/snapshots/products/rebuild — per-day
/// upsert from allocations x product costs (Node service math,
/// exact Decimal: spend 4dp, revenue/cost/profit 2dp HALF_UP).
pub async fn snapshot_rebuild(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let today = time::OffsetDateTime::now_utc().date();
    let end = q
        .to_date
        .as_deref()
        .map(parse_day)
        .transpose()?
        .unwrap_or(today);
    let start = q
        .from_date
        .as_deref()
        .map(parse_day)
        .transpose()?
        .unwrap_or(end - time::Duration::days(29));
    if end < start {
        return Ok(Json(
            json!({"rebuilt": 0, "from": day_iso(start), "to": day_iso(end)}),
        ));
    }
    let rebuilt = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let mut rebuilt = 0i64;
            let mut day = start;
            while day <= end {
                let day_s = format!(
                    "{:04}-{:02}-{:02}",
                    day.year(),
                    u8::from(day.month()),
                    day.day()
                );
                // (productId, allocatedSpend, ratio, marketingCost,
                //  price, quantity, orderId)
                let rows: Vec<(Uuid, String, String, String, String, i64, Uuid)> = sqlx::query_as(
                    "SELECT oi.\"productId\", a.\"allocatedSpend\"::text, \
                                pc.\"allocationRatio\"::text, \
                                pc.\"marketingCost\"::text, oi.price::text, \
                                oi.quantity, oi.\"orderId\" \
                         FROM \"MarketingCostAllocation\" a \
                         JOIN \"ProductMarketingCost\" pc \
                           ON pc.\"allocationId\"=a.id AND pc.tenant_id=$1::uuid \
                         JOIN \"OrderItem\" oi ON oi.id=pc.\"orderItemId\" \
                           AND oi.tenant_id=$1::uuid \
                         WHERE a.tenant_id=$1::uuid \
                           AND a.\"calculatedAt\" >= $2::date \
                           AND a.\"calculatedAt\" < ($2::date + 1) \
                           AND oi.\"productId\" IS NOT NULL",
                )
                .bind(t)
                .bind(&day_s)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let dec = |x: &str| x.parse::<Decimal>().unwrap_or(Decimal::ZERO);
                let mut per: HashMap<Uuid, (Decimal, Decimal, Decimal, HashSet<Uuid>, i64)> =
                    HashMap::new();
                for (pid, spend, ratio, cost, price, qty, order_id) in rows {
                    let e = per.entry(pid).or_insert((
                        Decimal::ZERO,
                        Decimal::ZERO,
                        Decimal::ZERO,
                        HashSet::new(),
                        0,
                    ));
                    e.0 += dec(&spend) * dec(&ratio);
                    e.1 += dec(&cost);
                    e.2 += dec(&price) * Decimal::from(qty);
                    e.3.insert(order_id);
                    e.4 += qty;
                }
                for (pid, (spend, cost, revenue, orders, qty)) in per {
                    let spend = round_dp(spend, 4);
                    let cost = round_dp(cost, 2);
                    let revenue = round_dp(revenue, 2);
                    let profit = round_dp(revenue - cost, 2);
                    sqlx::query(
                        "INSERT INTO \"MarketingDailyProductCost\" \
                         (id, tenant_id, \"productId\", date, spend, revenue, \
                          cost, profit, orders, quantity, \
                          \"createdAt\", \"updatedAt\") \
                         VALUES (gen_random_uuid(), $1::uuid, $2, $3::date, \
                                 $4::numeric, $5::numeric, $6::numeric, \
                                 $7::numeric, $8, $9, now(), now()) \
                         ON CONFLICT (tenant_id, \"productId\", date) \
                         DO UPDATE SET spend=$4::numeric, revenue=$5::numeric, \
                           cost=$6::numeric, profit=$7::numeric, orders=$8, \
                           quantity=$9, \"updatedAt\"=now()",
                    )
                    .bind(t)
                    .bind(pid)
                    .bind(&day_s)
                    .bind(spend.to_string())
                    .bind(revenue.to_string())
                    .bind(cost.to_string())
                    .bind(profit.to_string())
                    .bind(orders.len() as i64)
                    .bind(qty)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    rebuilt += 1;
                }
                day += time::Duration::days(1);
            }
            Ok::<_, ApiError>(rebuilt)
        })
    })
    .await?;
    Ok(Json(json!({
        "rebuilt": rebuilt, "from": day_iso(start), "to": day_iso(end),
    })))
}

/// POST /api/marketing/analysis/sync — named honest 501: Node
/// MarketingSyncService (provider campaigns/insights sync +
/// consumption) evidence blocked by GitHub 429; no queue seam.
pub async fn analysis_sync_not_yet() -> HandlerResult {
    Err(ApiError::not_implemented(
        "not yet ported (wave 23: marketing sync service leg — \
         provider sync evidence blocked, GitHub 429)",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn suggest_signals() {
        let products = vec![
            (
                "p1".into(),
                "Red Panjabi".into(),
                Some("red-panjabi".into()),
            ),
            ("p2".into(), "Blue Kurti".into(), Some("blue-kurti".into())),
        ];
        let out = suggest(
            "Blue Kurti Eid",
            Some("https://x.test/products/red-panjabi"),
            &HashSet::new(),
            &products,
            &HashMap::new(),
            0,
        );
        assert_eq!(out[0].signal, "landing_url");
        assert_eq!(out[1].signal, "entity_name");
        assert_eq!(normalize("Blue  Kurti!"), "blue-kurti-");
        assert_eq!(
            super::super::handlers_webhook::secret_of(&json!({"value": "s"})).as_deref(),
            Some("s")
        );
        let _ = Decimal::ONE;
    }
}
