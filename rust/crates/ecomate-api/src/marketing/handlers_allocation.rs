//! Allocation engine leg (wave 26): POST analysis/allocations/rebuild.
//! Node evidence: marketing-analysis.controller.ts (rebuildAllocations),
//! marketing-allocation.service.ts, allocation drizzle repository (SQL
//! truth): rebuildFromInsights scans MarketingCampaignInsight in
//! [fromDate, toDate], each spend>0 row runs allocateCampaignDate for
//! that UTC day. Mode from SystemSetting marketing_allocation_mode
//! (product_value|equal|quantity, default product_value, fail-to-default
//! on a separate read-only leg). Candidates: campaign attributions whose
//! order was created that UTC day, not trashed, attribution id ASC.
//! Currency via AdAccount (default USD); day spend_sync consumptions
//! give weighted dayRate and, when funded, source spend (else entry
//! spend). Exact Decimal; division unrounded, HALF_UP once at persist
//! (spend 4dp, cost 2dp, rate 4dp, ratio 6dp). Upsert ON CONFLICT
//! ("orderId","campaignId"); ProductMarketingCost replaced per
//! allocation; one tenant tx per campaign-day. Engine fns pub(crate)
//! for the sync lane (run_campaign_spend_allocations: consumption
//! groups, toDate EXCLUSIVE there, unlike rebuild's inclusive toDate).

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_db::{DbPool, with_tenant};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, ro, rw, tenant};
use super::handlers_money::{num, round_dp};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

/// One campaign-day allocation result (Node {allocated, orders}:
/// allocated = sum of persisted allocatedSpend, orders =
/// candidate count, including candidates skipped at <=0).
#[derive(Debug, Clone, Copy)]
pub(crate) struct AllocationOutcome {
    pub(crate) allocated: Decimal,
    pub(crate) orders: usize,
}

fn outcome_json(o: &AllocationOutcome) -> Value {
    json!({"allocated": num(o.allocated), "orders": o.orders})
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AllocationMode {
    ProductValue,
    Equal,
    Quantity,
}
impl AllocationMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::ProductValue => "product_value",
            Self::Equal => "equal",
            Self::Quantity => "quantity",
        }
    }
    /// Node: exact match against the mode list, else default.
    fn parse(value: Option<&Value>) -> Self {
        match value.and_then(Value::as_str) {
            Some("equal") => Self::Equal,
            Some("quantity") => Self::Quantity,
            _ => Self::ProductValue,
        }
    }
}

fn dec(s: Option<&str>) -> Decimal {
    s.and_then(|x| x.parse().ok()).unwrap_or(Decimal::ZERO)
}
/// HALF_UP at dp, rendered with exactly dp places (Node toFixed).
fn fixed(d: Decimal, dp: u32) -> String {
    let mut r = round_dp(d, dp);
    r.rescale(dp);
    r.to_string()
}
fn next_day(day: &str) -> Result<String, ApiError> {
    let f = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]")
        .map_err(|_| ApiError::bad("Invalid date"))?;
    let d = time::Date::parse(day, &f).map_err(|_| ApiError::bad("Invalid date"))?;
    let n = d + time::Duration::days(1);
    n.format(&f).map_err(|_| ApiError::bad("Invalid date"))
}
fn day_of(date_text: &str) -> String {
    date_text.chars().take(10).collect()
}

/// Node share by mode; every degenerate denominator falls back
/// to the equal split.
fn share(
    mode: AllocationMode,
    candidates: usize,
    order_total: Decimal,
    sum_totals: Decimal,
    order_qty: i64,
    sum_quantities: i64,
) -> Decimal {
    let equal = Decimal::ONE / Decimal::from(candidates.max(1) as i64);
    match mode {
        AllocationMode::Equal => equal,
        AllocationMode::Quantity => {
            if sum_quantities > 0 {
                Decimal::from(order_qty) / Decimal::from(sum_quantities)
            } else {
                equal
            }
        }
        AllocationMode::ProductValue => {
            if sum_totals > Decimal::ZERO {
                order_total / sum_totals
            } else {
                equal
            }
        }
    }
}

/// Node dayRate/sourceSpend from the day's spend_sync
/// consumptions ((consumedAmount, effectiveRate) pairs):
/// rate = weighted/funded when funded > 0 else 0; source =
/// funded when funded != 0 else the entry spend.
fn day_rate_and_source(
    consumptions: &[(Decimal, Decimal)],
    entry_spend: Decimal,
) -> (Decimal, Decimal) {
    let mut total_funded = Decimal::ZERO;
    let mut weighted = Decimal::ZERO;
    for (consumed, rate) in consumptions {
        total_funded += *consumed;
        weighted += *consumed * *rate;
    }
    let day_rate = if total_funded > Decimal::ZERO {
        weighted / total_funded
    } else {
        Decimal::ZERO
    };
    let source = if total_funded.is_zero() {
        entry_spend
    } else {
        total_funded
    };
    (day_rate, source)
}

/// Node resolveMode: separate read-only leg, ANY failure (or
/// unknown value) falls back to product_value.
async fn resolve_mode(db: &DbPool, t: Uuid) -> AllocationMode {
    let row = with_tenant(db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT value FROM "SystemSetting"
                   WHERE tenant_id=$1::uuid AND key='marketing_allocation_mode' LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await;
    match row {
        Ok(v) => AllocationMode::parse(v.as_ref()),
        Err(_) => AllocationMode::ProductValue,
    }
}

/// Node allocateCampaignDate: distribute one campaign-day's
/// spend to that day's attributed orders. `day` is YYYY-MM-DD
/// (UTC); spend <= 0 is a no-op {0, 0}.
pub(crate) async fn allocate_campaign_date(
    db: &DbPool,
    t: Uuid,
    campaign_id: &str,
    day: &str,
    spend: Decimal,
) -> Result<AllocationOutcome, ApiError> {
    if spend <= Decimal::ZERO {
        return Ok(AllocationOutcome {
            allocated: Decimal::ZERO,
            orders: 0,
        });
    }
    let day = day_of(day);
    let next = next_day(&day)?;
    let mode = resolve_mode(db, t).await;
    let campaign_id = campaign_id.to_string();
    with_tenant(db, t, rw(), |conn| {
        Box::pin(async move {
            // (attributionId, orderId, order total, trashed)
            let attributions: Vec<(String, String, Option<String>, bool)> = sqlx::query_as(
                r#"SELECT a.id::text, a."orderId"::text, o.total::text,
                     o."trashedAt" IS NOT NULL
                   FROM "OrderAttribution" a
                   JOIN "Order" o ON o.id = a."orderId" AND o.tenant_id=$1::uuid
                   WHERE a.tenant_id=$1::uuid AND a."campaignId"=$2::uuid
                     AND o."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC')
                     AND o."createdAt" < ($4::timestamptz AT TIME ZONE 'UTC')
                   ORDER BY a.id ASC"#,
            )
            .bind(t)
            .bind(&campaign_id)
            .bind(format!("{day}T00:00:00Z"))
            .bind(format!("{next}T00:00:00Z"))
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let candidates: Vec<_> = attributions.into_iter().filter(|a| !a.3).collect();
            if candidates.is_empty() {
                return Ok::<_, ApiError>(AllocationOutcome {
                    allocated: Decimal::ZERO,
                    orders: 0,
                });
            }
            let order_ids: Vec<String> = candidates.iter().map(|a| a.1.clone()).collect();
            // (item id, orderId, quantity, price)
            let item_rows: Vec<(String, String, i64, Option<String>)> = sqlx::query_as(
                r#"SELECT id::text, "orderId"::text, quantity::bigint, price::text
                   FROM "OrderItem"
                   WHERE tenant_id=$1::uuid AND "orderId"::text = ANY($2::text[])
                   ORDER BY id ASC"#,
            )
            .bind(t)
            .bind(&order_ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut items_by_order: HashMap<String, Vec<(String, i64, Decimal)>> = HashMap::new();
            for (id, order_id, qty, price) in item_rows {
                items_by_order
                    .entry(order_id)
                    .or_default()
                    .push((id, qty, dec(price.as_deref())));
            }
            let campaign: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT aa.currency FROM "MarketingCampaign" c
                   JOIN "AdAccount" aa ON aa.id = c."adAccountId"
                     AND aa.tenant_id=$1::uuid
                   WHERE c.tenant_id=$1::uuid AND c.id=$2::uuid LIMIT 1"#,
            )
            .bind(t)
            .bind(&campaign_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // Node: no campaign/account row -> USD.
            let allocated_currency: Option<String> = match campaign {
                Some((currency,)) => currency,
                None => Some("USD".to_string()),
            };
            let mut order_totals: HashMap<String, Decimal> = HashMap::new();
            let mut sum_totals = Decimal::ZERO;
            let mut order_quantities: HashMap<String, i64> = HashMap::new();
            let mut sum_quantities: i64 = 0;
            for a in &candidates {
                let total = dec(a.2.as_deref());
                order_totals.insert(a.1.clone(), total);
                sum_totals += total;
                let qty: i64 = items_by_order
                    .get(&a.1)
                    .map(|items| items.iter().map(|i| i.1).sum())
                    .unwrap_or(0);
                order_quantities.insert(a.1.clone(), qty);
                sum_quantities += qty;
            }
            let consumption_rows: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
                r#"SELECT "consumedAmount"::text, "effectiveRate"::text
                   FROM "MarketingConsumption" WHERE tenant_id=$1::uuid
                     AND "campaignId"=$2::uuid AND source='spend_sync'
                     AND "spendDate" >= $3::date AND "spendDate" < $4::date"#,
            )
            .bind(t)
            .bind(&campaign_id)
            .bind(&day)
            .bind(&next)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let consumptions: Vec<(Decimal, Decimal)> = consumption_rows
                .iter()
                .map(|r| (dec(r.0.as_deref()), dec(r.1.as_deref())))
                .collect();
            let (day_rate, source_spend) = day_rate_and_source(&consumptions, spend);

            let mut allocated_total = Decimal::ZERO;
            for a in &candidates {
                let order_id = &a.1;
                let share = share(
                    mode,
                    candidates.len(),
                    order_totals.get(order_id).copied().unwrap_or(Decimal::ZERO),
                    sum_totals,
                    order_quantities.get(order_id).copied().unwrap_or(0),
                    sum_quantities,
                );
                let allocated_spend = round_dp(source_spend * share, 4);
                if allocated_spend <= Decimal::ZERO {
                    continue;
                }
                allocated_total += allocated_spend;
                let allocated_cost = round_dp(allocated_spend * day_rate, 2);
                let (allocation_id,): (String,) = sqlx::query_as(
                    r#"INSERT INTO "MarketingCostAllocation" (tenant_id, id,
                         "orderId", "attributionId", "campaignId", "allocatedSpend",
                         "allocatedCurrency", "allocatedRate", "allocatedCost",
                         "allocationMethod", "calculatedAt")
                       VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid,
                         $4::uuid, $5::numeric, $6, $7::numeric, $8::numeric,
                         $9::"MarketingAllocationMethod", now())
                       ON CONFLICT ("orderId", "campaignId") DO UPDATE SET
                         "allocatedSpend" = EXCLUDED."allocatedSpend",
                         "allocatedCost" = EXCLUDED."allocatedCost",
                         "allocatedRate" = EXCLUDED."allocatedRate",
                         "allocationMethod" = EXCLUDED."allocationMethod",
                         "calculatedAt" = now()
                       RETURNING id::text"#,
                )
                .bind(t)
                .bind(order_id)
                .bind(&a.0)
                .bind(&campaign_id)
                .bind(fixed(allocated_spend, 4))
                .bind(allocated_currency.as_deref())
                .bind(fixed(day_rate, 4))
                .bind(fixed(allocated_cost, 2))
                .bind(mode.as_str())
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                // Replace product costs: ratio by item value
                // (price x quantity), equal when values sum <= 0.
                let items = items_by_order.get(order_id).cloned().unwrap_or_default();
                let mut item_sum = Decimal::ZERO;
                let item_values: Vec<(String, Decimal)> = items
                    .iter()
                    .map(|(id, qty, price)| {
                        let value = *price * Decimal::from(*qty);
                        item_sum += value;
                        (id.clone(), value)
                    })
                    .collect();
                sqlx::query(
                    r#"DELETE FROM "ProductMarketingCost"
                       WHERE tenant_id=$1::uuid AND "allocationId"=$2::uuid"#,
                )
                .bind(t)
                .bind(&allocation_id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                for (item_id, value) in &item_values {
                    let ratio = if item_sum > Decimal::ZERO {
                        *value / item_sum
                    } else {
                        Decimal::ONE / Decimal::from(items.len().max(1) as i64)
                    };
                    sqlx::query(
                        r#"INSERT INTO "ProductMarketingCost" (tenant_id, id,
                             "orderItemId", "allocationId", "marketingCost",
                             "allocationRatio", "calculatedAt")
                           VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid,
                             $4::numeric, $5::numeric, now())"#,
                    )
                    .bind(t)
                    .bind(item_id)
                    .bind(&allocation_id)
                    .bind(fixed(allocated_cost * ratio, 2))
                    .bind(fixed(ratio, 6))
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                }
            }
            Ok(AllocationOutcome {
                allocated: allocated_total,
                orders: candidates.len(),
            })
        })
    })
    .await
}

/// Node rebuildFromInsights: scan insights in [from, to]
/// (both inclusive, either optional), allocate each spend>0
/// row; results in scan order (date ASC, id ASC).
pub(crate) async fn rebuild_from_insights(
    db: &DbPool,
    t: Uuid,
    from_date: Option<&str>,
    to_date: Option<&str>,
) -> Result<Vec<AllocationOutcome>, ApiError> {
    let from = from_date.map(str::to_string);
    let to = to_date.map(str::to_string);
    let rows: Vec<(Option<String>, String, Option<String>)> = with_tenant(db, t, ro(), |conn| {
        Box::pin(async move {
            let rows = sqlx::query_as(
                r#"SELECT "campaignId"::text, date::text, spend::text
                       FROM "MarketingCampaignInsight" WHERE tenant_id=$1::uuid
                         AND ($2::text IS NULL OR date >= $2::date)
                         AND ($3::text IS NULL OR date <= $3::date)
                       ORDER BY date ASC, id ASC"#,
            )
            .bind(t)
            .bind(from.as_deref())
            .bind(to.as_deref())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows)
        })
    })
    .await?;
    let mut results = Vec::new();
    for (campaign_id, date, spend) in rows {
        let spend = dec(spend.as_deref());
        if spend <= Decimal::ZERO {
            continue;
        }
        match campaign_id {
            // Node passes a null campaignId through: no
            // attributions match, result {0, 0} is still pushed.
            None => results.push(AllocationOutcome {
                allocated: Decimal::ZERO,
                orders: 0,
            }),
            Some(campaign_id) => {
                results.push(
                    allocate_campaign_date(db, t, &campaign_id, &day_of(&date), spend).await?,
                );
            }
        }
    }
    Ok(results)
}

/// Node runCampaignSpendAllocations (sync lane): group
/// spend_sync consumptions by (campaign, spendDate) in
/// [from, to) — toDate EXCLUSIVE — and allocate each group.
/// Every group pushes a result, even at spend <= 0.
pub(crate) async fn run_campaign_spend_allocations(
    db: &DbPool,
    t: Uuid,
    from_date: Option<&str>,
    to_date: Option<&str>,
) -> Result<Vec<AllocationOutcome>, ApiError> {
    let from = from_date.map(str::to_string);
    let to = to_date.map(str::to_string);
    let rows: Vec<(Option<String>, Option<String>, Option<String>)> =
        with_tenant(db, t, ro(), |conn| {
            Box::pin(async move {
                let rows = sqlx::query_as(
                    r#"SELECT "campaignId"::text, "spendDate"::text,
                         COALESCE(SUM("consumedAmount"), 0)::text
                       FROM "MarketingConsumption" WHERE tenant_id=$1::uuid
                         AND "campaignId" IS NOT NULL AND source='spend_sync'
                         AND ($2::text IS NULL OR "spendDate" >= $2::date)
                         AND ($3::text IS NULL OR "spendDate" < $3::date)
                       GROUP BY "campaignId", "spendDate"
                       ORDER BY "spendDate" ASC, "campaignId" ASC"#,
                )
                .bind(t)
                .bind(from.as_deref())
                .bind(to.as_deref())
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(rows)
            })
        })
        .await?;
    let mut results = Vec::new();
    for (campaign_id, spend_date, spend) in rows {
        let (Some(campaign_id), Some(spend_date)) = (campaign_id, spend_date) else {
            continue;
        };
        results.push(
            allocate_campaign_date(
                db,
                t,
                &campaign_id,
                &day_of(&spend_date),
                dec(spend.as_deref()),
            )
            .await?,
        );
    }
    Ok(results)
}

/// fromDate/toDate query (Node controller @Query names).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllocationRebuildQuery {
    pub from_date: Option<String>, // inclusive YYYY-MM-DD
    pub to_date: Option<String>,   // inclusive YYYY-MM-DD
}

/// POST /api/marketing/analysis/allocations/rebuild — rebuild
/// allocations from insight rows; returns the per-row
/// [{allocated, orders}] array (Node rebuildAllocations).
pub async fn allocations_rebuild(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<AllocationRebuildQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let results =
        rebuild_from_insights(&s.db, t, q.from_date.as_deref(), q.to_date.as_deref()).await?;
    Ok(Json(Value::Array(
        results.iter().map(outcome_json).collect(),
    )))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    fn d(s: &str) -> Decimal {
        s.parse().unwrap()
    }
    #[test]
    fn mode_parse_defaults() {
        for (v, m) in [
            ("equal", AllocationMode::Equal),
            ("quantity", AllocationMode::Quantity),
            ("product_value", AllocationMode::ProductValue),
            ("bogus", AllocationMode::ProductValue),
        ] {
            assert_eq!(AllocationMode::parse(Some(&json!(v))), m);
        }
        assert_eq!(AllocationMode::parse(None), AllocationMode::ProductValue);
        assert_eq!(
            AllocationMode::parse(Some(&json!(42))),
            AllocationMode::ProductValue
        );
    }
    #[test]
    fn share_modes_and_fallbacks() {
        use AllocationMode::*;
        assert_eq!(share(ProductValue, 4, d("30"), d("120"), 1, 4), d("0.25"));
        // zero totals / zero quantities fall back to equal.
        assert_eq!(share(ProductValue, 4, d("0"), d("0"), 1, 4), d("0.25"));
        assert_eq!(share(Quantity, 4, d("0"), d("0"), 0, 0), d("0.25"));
        assert_eq!(
            share(Equal, 3, d("99"), d("100"), 9, 10),
            Decimal::ONE / d("3")
        );
        assert_eq!(share(Quantity, 4, d("0"), d("0"), 2, 8), d("0.25"));
    }
    #[test]
    fn day_rate_weighted_and_source() {
        // funded 100@110 + 50@120: rate 17000/150, source funded.
        let (rate, source) =
            day_rate_and_source(&[(d("100"), d("110")), (d("50"), d("120"))], d("999"));
        assert_eq!(fixed(rate, 4), "113.3333");
        assert_eq!(source, d("150"));
        // no consumptions: rate 0, source = entry spend.
        let (rate, source) = day_rate_and_source(&[], d("42.5"));
        assert_eq!(rate, Decimal::ZERO);
        assert_eq!(source, d("42.5"));
        // funded nets zero: rate 0, source = entry spend.
        let (rate, source) = day_rate_and_source(&[(d("10"), d("5")), (d("-10"), d("5"))], d("7"));
        assert_eq!(rate, Decimal::ZERO);
        assert_eq!(source, d("7"));
    }
    #[test]
    fn fixed_half_up_places() {
        assert_eq!(fixed(d("1.005"), 2), "1.01");
        assert_eq!(fixed(d("10.5"), 4), "10.5000");
        assert_eq!(fixed(d("0.1234565"), 6), "0.123457");
        assert_eq!(fixed(d("2"), 2), "2.00");
    }
    #[test]
    fn next_day_bounds() {
        assert_eq!(next_day("2026-12-22").unwrap(), "2026-12-23");
        assert_eq!(next_day("2026-12-31").unwrap(), "2027-01-01");
        assert!(next_day("2026-02-30").is_err());
        assert_eq!(day_of("2026-12-22 00:00:00"), "2026-12-22");
    }
}
