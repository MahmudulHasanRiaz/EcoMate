//! Funding/payments money legs (wave 23). Node evidence:
//! marketing-funding.service.ts, marketing-payment.service.ts,
//! marketing-consumption.service.ts (+ controllers) on main
//! (GitHub 429 stopped further reads: dto/constants/pinned-repo
//! column shapes unverified — see MARKETING-COVERAGE.md).
//! Money is exact Decimal, HALF_UP (MidpointAwayFromZero) at the
//! Node Math.round points; never f64. Posting is exactly-once:
//! row FOR UPDATE, status/journalEntryId check, journal insert
//! and status flip in ONE tenant tx (Node: separate calls).
//! Marketing prepaid/payable/expense accounts are looked up by
//! Node name; the account CODE constants were behind the 429, so
//! ensure-create is NOT guessed — absent account = honest 501
//! before any mutation (tx rolls back).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, rw, tenant, uuid};
use super::handlers_journal::{journal_json, period_for, post_journal, require_account};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

pub(super) fn dec_value(v: &Value) -> Option<Decimal> {
    match v {
        Value::Number(n) => n.to_string().parse().ok(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}
pub(super) fn round_dp(d: Decimal, dp: u32) -> Decimal {
    d.round_dp_with_strategy(dp, RoundingStrategy::MidpointAwayFromZero)
}
pub(super) fn num(d: Decimal) -> Value {
    serde_json::from_str(&d.normalize().to_string()).unwrap_or(json!(0))
}
fn dec_text(s: Option<&str>) -> Decimal {
    s.and_then(|x| x.parse().ok()).unwrap_or(Decimal::ZERO)
}
/// Date/datetime input -> timestamptz bind text (Node new Date()).
fn ts_input(s: &str) -> Result<String, ApiError> {
    let s = s.trim();
    let date_ok = s.len() >= 10
        && s.as_bytes()[4] == b'-'
        && s.as_bytes()[7] == b'-'
        && s[..10].chars().all(|c| c.is_ascii_digit() || c == '-');
    if !date_ok {
        return Err(ApiError::bad("Invalid date"));
    }
    Ok(if s.len() == 10 {
        format!("{s}T00:00:00Z")
    } else {
        s.to_string()
    })
}

// ── Funding create ──────────────────────────────────────────────
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFunding {
    ad_account_id: String,
    funding_type: Option<String>,
    funding_source: Option<String>,
    funding_date: String,
    currency: Option<String>,
    currency_amount: Value,
    base_currency: Option<String>,
    base_amount: Option<Value>,
    effective_rate: Option<Value>,
    reference: Option<String>,
    remarks: Option<String>,
}

/// POST /api/marketing/funding — entry (draft) + ledger lot, one tx.
pub async fn create_funding(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Json(dto): Json<CreateFunding>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let acct = uuid(&dto.ad_account_id)?;
    let currency_amount = round_dp(
        dec_value(&dto.currency_amount)
            .ok_or_else(|| ApiError::bad("currencyAmount must be a number"))?,
        2,
    );
    let rate_in = dto.effective_rate.as_ref().and_then(dec_value);
    let computed_base = match dto.base_amount.as_ref().and_then(dec_value) {
        Some(b) => b,
        None => round_dp(currency_amount * rate_in.unwrap_or(Decimal::ZERO), 2),
    };
    if computed_base <= Decimal::ZERO {
        return Err(ApiError::bad(
            "baseAmount is required when currency is not the base currency",
        ));
    }
    if currency_amount == Decimal::ZERO {
        return Err(ApiError::bad("currencyAmount must be non-zero"));
    }
    let effective_rate = rate_in.unwrap_or(computed_base / currency_amount);
    let funding_date = ts_input(&dto.funding_date)?;
    let funding_type = dto.funding_type.clone().unwrap_or_else(|| "paid".into());
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            // platform copied from the connection's platform slug
            // (type-preserving; slug enum name unverified).
            let entry: Option<(Uuid,)> = sqlx::query_as(
                "INSERT INTO \"MarketingFundingEntry\" \
                 (id, tenant_id, platform, \"adAccountId\", \"fundingType\", \
                  \"fundingSource\", \"fundingDate\", currency, \"currencyAmount\", \
                  \"baseCurrency\", \"baseAmount\", \"effectiveRate\", reference, \
                  remarks, status, \"createdBy\", \"createdAt\", \"updatedAt\") \
                 SELECT gen_random_uuid(), $1::uuid, p.slug, a.id, $3, $4, \
                        $5::timestamptz, COALESCE($6, a.currency), $7::numeric, \
                        COALESCE($8, 'BDT'), $9::numeric, $10::numeric, $11, \
                        $12, 'draft', NULL, now(), now() \
                 FROM \"AdAccount\" a \
                 JOIN \"MarketingConnection\" c \
                   ON c.id=a.\"connectionId\" AND c.tenant_id=$1::uuid \
                 JOIN \"MarketingPlatform\" p ON p.id=c.\"platformId\" \
                 WHERE a.tenant_id=$1::uuid AND a.id=$2 RETURNING id",
            )
            .bind(t)
            .bind(acct)
            .bind(&funding_type)
            .bind(dto.funding_source.as_deref())
            .bind(&funding_date)
            .bind(dto.currency.as_deref())
            .bind(currency_amount.to_string())
            .bind(dto.base_currency.as_deref())
            .bind(computed_base.to_string())
            .bind(effective_rate.to_string())
            .bind(dto.reference.as_deref())
            .bind(dto.remarks.as_deref())
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((entry_id,)) = entry else {
                return Err(ApiError::not_found_msg("Ad account not found"));
            };
            sqlx::query(
                "INSERT INTO \"MarketingFundingLedger\" \
                 (id, tenant_id, \"fundingEntryId\", \"adAccountId\", \"fundingType\", \
                  \"receivedAmount\", \"remainingAmount\", \"effectiveRate\", \
                  \"consumedAmount\", status, \"createdAt\", \"updatedAt\") \
                 SELECT gen_random_uuid(), $1::uuid, e.id, e.\"adAccountId\", \
                        e.\"fundingType\", $3::numeric, $3::numeric, \
                        e.\"effectiveRate\", 0, 'confirmed', now(), now() \
                 FROM \"MarketingFundingEntry\" e \
                 WHERE e.tenant_id=$1::uuid AND e.id=$2",
            )
            .bind(t)
            .bind(entry_id)
            .bind(currency_amount.to_string())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::one(conn, t, "MarketingFundingEntry", entry_id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    Ok(Json(row))
}

// ── Funding post ────────────────────────────────────────────────
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostFunding {
    funding_account_id: Option<String>,
}

/// POST /api/marketing/funding/{id}/post — Dr Prepaid / Cr funding
/// account; promotional = no journal. Exactly-once (FOR UPDATE).
pub async fn post_funding(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Json(dto): Json<PostFunding>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let out = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            type FundingRow = (
                String,
                String,
                Option<Uuid>,
                String,
                Option<String>,
                String,
                String,
            );
            let row: Option<FundingRow> = sqlx::query_as(
                "SELECT e.status::text, e.\"fundingType\"::text, \
                            e.\"journalEntryId\", e.\"baseAmount\"::text, \
                            e.reference, a.name, \
                            to_char(e.\"fundingDate\" AT TIME ZONE 'UTC', \
                                    'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') \
                     FROM \"MarketingFundingEntry\" e \
                     JOIN \"AdAccount\" a ON a.id=e.\"adAccountId\" \
                       AND a.tenant_id=$1::uuid \
                     WHERE e.tenant_id=$1::uuid AND e.id=$2 FOR UPDATE OF e",
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((status, ftype, journal_id, base, reference, acct_name, fdate)) = row else {
                return Err(ApiError::not_found_msg("Funding entry not found"));
            };
            if status != "confirmed" {
                return Err(ApiError::conflict(format!(
                    "Cannot post entry in status \"{status}\" (confirm it first)"
                )));
            }
            if journal_id.is_some() {
                return Err(ApiError::conflict("Entry is already posted to accounting"));
            }
            let (period_id, is_closed) = period_for(conn, t, &fdate).await?.ok_or_else(|| {
                ApiError::bad("No open-or-past financial period covers the funding date")
            })?;
            if is_closed {
                return Err(ApiError::bad(
                    "Financial period is closed — funding cannot be posted",
                ));
            }
            let mut journal = Value::Null;
            let mut new_journal_id: Option<Uuid> = None;
            let mut entry_no: Option<String> = None;
            if ftype != "promotional" {
                let prepaid = require_account(conn, t, "Marketing Prepaid Credit").await?;
                let funding_acct_id = dto
                    .funding_account_id
                    .as_deref()
                    .map(uuid)
                    .transpose()?
                    .ok_or_else(|| ApiError::not_found_msg("Funding account not found"))?;
                let fa: Option<(String, bool)> = sqlx::query_as(
                    "SELECT name, \"isGroup\" FROM \"Account\" \
                     WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(funding_acct_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let Some((fa_name, fa_group)) = fa else {
                    return Err(ApiError::not_found_msg("Funding account not found"));
                };
                if fa_group {
                    return Err(ApiError::bad(format!(
                        "Account \"{fa_name}\" is a group account and cannot be posted to"
                    )));
                }
                let desc = format!(
                    "Marketing funding — {acct_name}{}",
                    reference
                        .as_deref()
                        .map(|r| format!(" ({r})"))
                        .unwrap_or_default()
                );
                let (jid, jno) = post_journal(
                    conn,
                    t,
                    period_id,
                    &fdate,
                    &desc,
                    &format!("FUND-{}", &id.to_string()[..8]),
                    (prepaid, "Marketing prepaid credit deposit"),
                    (funding_acct_id, "Funding source"),
                    dec_text(Some(&base)),
                )
                .await?;
                journal = journal_json(conn, t, jid).await?;
                new_journal_id = Some(jid);
                entry_no = Some(jno);
            }
            sqlx::query(
                "UPDATE \"MarketingFundingEntry\" SET \"journalEntryId\"=$3, \
                 status='posted', \"postedAt\"=now(), \"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(id)
            .bind(new_journal_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::audit(
                conn,
                t,
                "funding.post",
                "funding",
                id,
                json!({"entryNo": entry_no, "fundingType": ftype}),
            )
            .await?;
            let mut updated = repo::one(conn, t, "MarketingFundingEntry", id)
                .await?
                .unwrap_or_else(|| json!({}));
            if let Some(o) = updated.as_object_mut() {
                o.insert("journalEntry".into(), journal);
            }
            Ok::<_, ApiError>(updated)
        })
    })
    .await?;
    Ok(Json(out))
}

// ── Consume (FIFO) ──────────────────────────────────────────────
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumeFunding {
    campaign_id: String,
    amount: Value,
    source: Option<String>,
}

/// POST /api/marketing/funding/consume — FIFO draw, accrual +
/// threshold journals, ONE tx (Node: per-row txs). Period
/// missing/closed skips the journal only (Node warn-and-skip).
pub async fn consume_funding(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Json(dto): Json<ConsumeFunding>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let campaign_id = uuid(&dto.campaign_id)?;
    let amount = dec_value(&dto.amount).ok_or_else(|| ApiError::bad("amount must be a number"))?;
    if amount <= Decimal::ZERO {
        return Ok(Json(json!({"consumedRows": 0, "shortfall": 0})));
    }
    let source = dto.source.clone().unwrap_or_else(|| "allocation".into());
    let out = with_tenant(&s.db, t, rw(), |conn| {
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
            let now_iso = time::OffsetDateTime::now_utc()
                .format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default();
            let period = period_for(conn, t, &now_iso)
                .await?
                .filter(|(_, closed)| !closed);
            let mut remaining = amount;
            let mut consumed_rows = 0i64;
            let mut last_paid_rate = Decimal::ZERO;
            for (lot_id, ftype, rem_s, cons_s, rate_s) in lots {
                if remaining <= Decimal::ZERO {
                    break;
                }
                let lot_remaining = dec_text(Some(&rem_s));
                let take = remaining.min(lot_remaining);
                if take <= Decimal::ZERO {
                    continue;
                }
                let rate = dec_text(Some(&rate_s));
                let calculated_cost = round_dp(take * rate, 2);
                sqlx::query(
                    "INSERT INTO \"MarketingConsumption\" \
                     (id, tenant_id, \"ledgerId\", \"campaignId\", \
                      \"consumedAmount\", \"effectiveRate\", \"calculatedCost\", \
                      \"spendDate\", source, \"createdAt\", \"updatedAt\") \
                     VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4::numeric, \
                             $5::numeric, $6::numeric, NULL, $7, now(), now())",
                )
                .bind(t)
                .bind(lot_id)
                .bind(campaign_id)
                .bind(take.to_string())
                .bind(rate.to_string())
                .bind(calculated_cost.to_string())
                .bind(&source)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let new_remaining = lot_remaining - take;
                sqlx::query(
                    "UPDATE \"MarketingFundingLedger\" SET \
                     \"remainingAmount\"=$3::numeric, \
                     \"consumedAmount\"=$4::numeric, \
                     status = CASE WHEN $3::numeric = 0 \
                                   THEN 'fully_consumed' \
                                   ELSE 'partially_consumed' END, \
                     \"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(t)
                .bind(lot_id)
                .bind(new_remaining.to_string())
                .bind((dec_text(Some(&cons_s)) + take).to_string())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if calculated_cost > Decimal::ZERO && ftype != "promotional" {
                    last_paid_rate = rate;
                    if let Some((period_id, _)) = period {
                        let expense = require_account(conn, t, "Marketing Expenses").await?;
                        let prepaid = require_account(conn, t, "Marketing Prepaid Credit").await?;
                        post_journal(
                            conn,
                            t,
                            period_id,
                            &now_iso,
                            &format!("Marketing consumption — campaign {campaign_id}"),
                            &format!("MCON-{}-{}", &campaign_id.to_string()[..8], &now_iso[..10]),
                            (expense, "Marketing expense recognized at spend time"),
                            (prepaid, "Marketing prepaid credit consumed"),
                            calculated_cost,
                        )
                        .await?;
                    }
                }
                remaining = round_dp((remaining - take).max(Decimal::ZERO), 4);
                consumed_rows += 1;
            }
            let shortfall = round_dp(remaining, 4);
            if shortfall > Decimal::new(1, 4)
                && last_paid_rate > Decimal::ZERO
                && let Some((period_id, _)) = period
            {
                let expense = require_account(conn, t, "Marketing Expenses").await?;
                let payable = require_account(conn, t, "Marketing Payable").await?;
                post_journal(
                    conn,
                    t,
                    period_id,
                    &now_iso,
                    &format!("Marketing threshold (unfunded) — campaign {campaign_id}"),
                    &format!("MTH-{}-{}", &campaign_id.to_string()[..8], &now_iso[..10]),
                    (expense, "Marketing expense from unfunded spend"),
                    (payable, "Threshold payable to platform"),
                    round_dp(shortfall * last_paid_rate, 2),
                )
                .await?;
            }
            Ok::<_, ApiError>(json!({"consumedRows": consumed_rows, "shortfall": num(shortfall)}))
        })
    })
    .await?;
    Ok(Json(out))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn half_up_poisha() {
        assert_eq!(round_dp(Decimal::new(1005, 3), 2).to_string(), "1.01");
        assert_eq!(round_dp(Decimal::new(1004, 3), 2).to_string(), "1.00");
        assert_eq!(dec_value(&json!("12.340")).unwrap(), Decimal::new(12340, 3));
        assert_eq!(ts_input("2026-12-22").unwrap(), "2026-12-22T00:00:00Z");
        assert!(ts_input("nope").is_err());
    }
}
