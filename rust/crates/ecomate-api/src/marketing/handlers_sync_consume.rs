//! Insight-spend consumption (wave 26): Node
//! `marketing-consumption.service.ts` consumeInsightSpend +
//! consume (FIFO lots, accrual/threshold journals, idempotent
//! delta per campaign-day). Money exact Decimal, HALF_UP at Node
//! Math.round points. Account ensure-create by Node code
//! constants (marketing.constants.ts, now in evidence).
//! Analytics-cache invalidation has no seam in this copy (gap).

use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{MarketingState, rw};
use super::handlers_journal::{period_for, post_journal};
use super::handlers_money::{num, round_dp};
use super::repo;

const EXPENSE: (&str, &str, &str) = ("marketing-expense", "Marketing Expenses", "expense");
const PREPAID: (&str, &str, &str) = ("marketing-prepaid", "Marketing Prepaid Credit", "asset");
const PAYABLE: (&str, &str, &str) = ("marketing-payable", "Marketing Payable", "liability");

/// Node ensureAccount: by code, create when absent.
async fn ensure_account(
    conn: &mut PgConnection,
    t: Uuid,
    (code, name, kind): (&str, &str, &str),
) -> Result<Uuid, ApiError> {
    let row: Option<(Uuid,)> = sqlx::query_as(
        "SELECT id FROM \"Account\" WHERE tenant_id=$1::uuid AND code=$2 \
         ORDER BY \"createdAt\" LIMIT 1",
    )
    .bind(t)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((id,)) = row {
        return Ok(id);
    }
    // type literal whitelisted so PG infers the AccountType enum.
    let sql = format!(
        "INSERT INTO \"Account\" (id, tenant_id, code, name, type, \"isGroup\", \
         \"createdAt\", \"updatedAt\") VALUES (gen_random_uuid(), $1::uuid, $2, $3, \
         '{kind}', false, now(), now()) RETURNING id"
    );
    let (id,): (Uuid,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(code)
        .bind(name)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    Ok(id)
}

/// Node allocation.runCampaignSpendAllocations() — real engine
/// (handlers_allocation, wave 26 lane A).
pub(super) async fn run_campaign_spend_allocations_hook(
    s: &MarketingState,
    t: Uuid,
) -> Result<(), ApiError> {
    super::handlers_allocation::run_campaign_spend_allocations(&s.db, t, None, None).await?;
    Ok(())
}

/// Node consumeInsightSpend: per-entry best-effort (warn, never
/// fail sync); delta-only so re-sync never double-draws.
pub(super) async fn consume_insight_spend(
    s: &MarketingState,
    t: Uuid,
    entries: &[(Uuid, String, Decimal)],
) {
    for (campaign_id, date, spend) in entries {
        if let Err(e) = consume_one(s, t, *campaign_id, date, *spend).await {
            tracing::warn!(
                campaign = %campaign_id,
                error = %e.0.message.as_str().unwrap_or_default(),
                "marketing consumption failed for campaign"
            );
        }
    }
}

async fn consume_one(
    s: &MarketingState,
    t: Uuid,
    campaign_id: Uuid,
    date: &str,
    spend: Decimal,
) -> Result<(), ApiError> {
    let date = date.to_string();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let camp: Option<(Uuid,)> = sqlx::query_as(
                "SELECT \"adAccountId\" FROM \"MarketingCampaign\" \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(campaign_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((ad_account_id,)) = camp else {
                return Err(ApiError::bad("Campaign not found"));
            };
            // Node consumedForDay: spend_sync rows on that UTC day.
            let (already_s,): (Option<String>,) = sqlx::query_as(
                "SELECT sum(\"consumedAmount\")::text FROM \"MarketingConsumption\" \
                 WHERE tenant_id=$1::uuid AND \"campaignId\"=$2 \
                   AND source='spend_sync' AND \"spendDate\"=$3::date",
            )
            .bind(t)
            .bind(campaign_id)
            .bind(&date)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let already: Decimal = already_s
                .as_deref()
                .and_then(|x| x.parse().ok())
                .unwrap_or(Decimal::ZERO);
            let delta = round_dp(spend - already, 4);
            if delta <= Decimal::new(1, 4) {
                return Ok(());
            }
            // FIFO lots (Node order fundingType, createdAt, id).
            let lots: Vec<(Uuid, String, String, String, String)> = sqlx::query_as(
                "SELECT id, \"fundingType\"::text, \"remainingAmount\"::text, \
                        \"consumedAmount\"::text, \"effectiveRate\"::text \
                 FROM \"MarketingFundingLedger\" \
                 WHERE tenant_id=$1::uuid AND \"adAccountId\"=$2 \
                   AND status IN ('confirmed','partially_consumed') \
                   AND \"remainingAmount\" > 0 \
                 ORDER BY \"fundingType\"::text ASC, \"createdAt\" ASC, id ASC \
                 FOR UPDATE",
            )
            .bind(t)
            .bind(ad_account_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let ts = format!("{date}T00:00:00Z");
            let period = period_for(conn, t, &ts).await?.filter(|(_, c)| !c);
            if period.is_none() {
                tracing::warn!(date = %date, "no open period for marketing journal — skipping");
            }
            let mut remaining = delta;
            let mut last_paid_rate = Decimal::ZERO;
            for (lot_id, ftype, rem_s, cons_s, rate_s) in lots {
                if remaining <= Decimal::ZERO {
                    break;
                }
                let lot_remaining: Decimal = rem_s.parse().unwrap_or(Decimal::ZERO);
                let take = remaining.min(lot_remaining);
                if take <= Decimal::ZERO {
                    continue;
                }
                let rate: Decimal = rate_s.parse().unwrap_or(Decimal::ZERO);
                let cost = round_dp(take * rate, 2);
                sqlx::query(
                    "INSERT INTO \"MarketingConsumption\" \
                     (id, tenant_id, \"ledgerId\", \"campaignId\", \"consumedAmount\", \
                      \"effectiveRate\", \"calculatedCost\", \"spendDate\", source, \
                      \"createdAt\", \"updatedAt\") \
                     VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4::numeric, \
                             $5::numeric, $6::numeric, $7::date, 'spend_sync', now(), now())",
                )
                .bind(t)
                .bind(lot_id)
                .bind(campaign_id)
                .bind(take.to_string())
                .bind(rate.to_string())
                .bind(cost.to_string())
                .bind(&date)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let new_remaining = lot_remaining - take;
                let consumed: Decimal = cons_s.parse().unwrap_or(Decimal::ZERO);
                sqlx::query(
                    "UPDATE \"MarketingFundingLedger\" SET \
                     \"remainingAmount\"=$3::numeric, \"consumedAmount\"=$4::numeric, \
                     status = CASE WHEN $3::numeric < 0.000000001 \
                                   THEN 'fully_consumed' ELSE 'partially_consumed' END, \
                     \"updatedAt\"=now() WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(lot_id)
                .bind(new_remaining.to_string())
                .bind((consumed + take).to_string())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                // Accrual journal only for paid credit (Node).
                if cost > Decimal::ZERO && ftype != "promotional" {
                    last_paid_rate = rate;
                    if let Some((period_id, _)) = period {
                        let expense = ensure_account(conn, t, EXPENSE).await?;
                        let prepaid = ensure_account(conn, t, PREPAID).await?;
                        post_journal(
                            conn,
                            t,
                            period_id,
                            &ts,
                            &format!("Marketing consumption — campaign {campaign_id}"),
                            &format!("MCON-{}-{date}", &campaign_id.to_string()[..8]),
                            (expense, "Marketing expense recognized at spend time"),
                            (prepaid, "Marketing prepaid credit consumed"),
                            cost,
                        )
                        .await?;
                    }
                }
                remaining = round_dp((remaining - take).max(Decimal::ZERO), 4);
            }
            let shortfall = round_dp(remaining, 4);
            if shortfall > Decimal::new(1, 4) {
                tracing::warn!(
                    campaign = %campaign_id, shortfall = %num(shortfall),
                    date = %date, "unfunded marketing spend"
                );
                if last_paid_rate > Decimal::ZERO
                    && let Some((period_id, _)) = period
                {
                    let expense = ensure_account(conn, t, EXPENSE).await?;
                    let payable = ensure_account(conn, t, PAYABLE).await?;
                    post_journal(
                        conn,
                        t,
                        period_id,
                        &ts,
                        &format!("Marketing threshold (unfunded) — campaign {campaign_id}"),
                        &format!("MTH-{}-{date}", &campaign_id.to_string()[..8]),
                        (expense, "Marketing expense from unfunded spend"),
                        (payable, "Threshold payable to platform"),
                        round_dp(shortfall * last_paid_rate, 2),
                    )
                    .await?;
                }
            }
            Ok::<_, ApiError>(())
        })
    })
    .await
}
