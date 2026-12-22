//! Marketing payments money legs (wave 23): create, reconcile,
//! post-to-accounting, credit-due. Node evidence:
//! marketing-payment.service.ts + controller. Exact Decimal
//! HALF_UP at Node Math.round points; post exactly-once
//! (FOR UPDATE + journalEntryId check + journal + flip, one tx).
//! Payable account by Node name (code constant behind GitHub
//! 429; absent = honest 501, never guessed ensure-create).

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult, PageQuery};
use super::handlers::{MarketingState, ro, rw, tenant, uuid};
use super::handlers_journal::{journal_json, period_for, post_journal, require_account};
use super::handlers_money::{dec_value, num, round_dp};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

fn dec_text(s: Option<&str>) -> Decimal {
    s.and_then(|x| x.parse().ok()).unwrap_or(Decimal::ZERO)
}
fn ts_input(s: &str) -> Result<String, ApiError> {
    let s = s.trim();
    if s.len() < 10 || s.as_bytes()[4] != b'-' || s.as_bytes()[7] != b'-' {
        return Err(ApiError::bad("Invalid date"));
    }
    Ok(if s.len() == 10 {
        format!("{s}T00:00:00Z")
    } else {
        s.to_string()
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePayment {
    ad_account_id: String,
    provider_payment_id: Option<String>,
    platform_amount: Value,
    platform_currency: Option<String>,
    payment_date: String,
    notes: Option<String>,
    source_account_id: Option<String>,
}

/// POST /api/marketing/payments
pub async fn create_payment(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Json(dto): Json<CreatePayment>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let acct = uuid(&dto.ad_account_id)?;
    let amount = dec_value(&dto.platform_amount)
        .ok_or_else(|| ApiError::bad("platformAmount must be a number"))?;
    let payment_date = ts_input(&dto.payment_date)?;
    let source_acct = dto.source_account_id.as_deref().map(uuid).transpose()?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let ad: Option<(String, Option<Uuid>)> = sqlx::query_as(
                "SELECT currency, \"defaultPaymentAccountId\" FROM \"AdAccount\" \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(acct)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((currency, default_acct)) = ad else {
                return Err(ApiError::not_found_msg("Ad account not found"));
            };
            if let Some(pid) = dto.provider_payment_id.as_deref() {
                let (n,): (i64,) = sqlx::query_as(
                    "SELECT count(*) FROM \"MarketingPayment\" \
                     WHERE tenant_id=$1::uuid AND \"providerPaymentId\"=$2",
                )
                .bind(t)
                .bind(pid)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if n > 0 {
                    return Err(ApiError::conflict(format!(
                        "Payment with provider ID \"{pid}\" already exists"
                    )));
                }
            }
            let id = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO \"MarketingPayment\" \
                 (id, tenant_id, \"adAccountId\", \"providerPaymentId\", \
                  \"platformAmount\", \"platformCurrency\", \"paymentDate\", \
                  notes, \"sourceAccountId\", status, \"createdAt\", \"updatedAt\") \
                 VALUES ($1, $2::uuid, $3, $4, $5::numeric, $6, \
                         $7::timestamptz, $8, $9, 'pending', now(), now())",
            )
            .bind(id)
            .bind(t)
            .bind(acct)
            .bind(dto.provider_payment_id.as_deref())
            .bind(amount.to_string())
            .bind(dto.platform_currency.as_deref().unwrap_or(&currency))
            .bind(&payment_date)
            .bind(dto.notes.as_deref())
            .bind(source_acct.or(default_acct))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::one(conn, t, "MarketingPayment", id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Ad account not found"))?;
    Ok(Json(row))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcilePayment {
    actual_cost: Value,
    base_currency: Option<String>,
    fee_amount: Option<Value>,
    tax_amount: Option<Value>,
    processing_fee: Option<Value>,
}

/// POST /api/marketing/payments/{id}/reconcile — derive FX rate
/// (4dp HALF_UP, Node Math.round(x*10000)/10000).
pub async fn reconcile_payment(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Json(dto): Json<ReconcilePayment>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let actual_cost =
        dec_value(&dto.actual_cost).ok_or_else(|| ApiError::bad("actualCost must be a number"))?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let cur: Option<(String, String)> = sqlx::query_as(
                "SELECT status::text, \"platformAmount\"::text \
                 FROM \"MarketingPayment\" \
                 WHERE tenant_id=$1::uuid AND id=$2 FOR UPDATE",
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((status, platform_s)) = cur else {
                return Err(ApiError::not_found_msg("Payment not found"));
            };
            if status == "reconciled" {
                return Err(ApiError::conflict("Payment is already reconciled"));
            }
            let platform_amount = dec_text(Some(&platform_s));
            if platform_amount <= Decimal::ZERO {
                return Err(ApiError::bad("Platform amount must be positive"));
            }
            let effective_rate = round_dp(actual_cost / platform_amount, 4);
            let opt = |v: &Option<Value>| v.as_ref().and_then(dec_value).map(|d| d.to_string());
            sqlx::query(
                "UPDATE \"MarketingPayment\" SET \"actualCost\"=$3::numeric, \
                 \"baseCurrency\"=COALESCE($4,'BDT'), \
                 \"effectiveRate\"=$5::numeric, \"feeAmount\"=$6::numeric, \
                 \"taxAmount\"=$7::numeric, \"processingFee\"=$8::numeric, \
                 status='reconciled', \"reconciledAt\"=now(), \"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(id)
            .bind(actual_cost.to_string())
            .bind(dto.base_currency.as_deref())
            .bind(effective_rate.to_string())
            .bind(opt(&dto.fee_amount))
            .bind(opt(&dto.tax_amount))
            .bind(opt(&dto.processing_fee))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            repo::one(conn, t, "MarketingPayment", id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Payment not found"))?;
    Ok(Json(row))
}

/// POST /api/marketing/payments/{id}/post — Dr Marketing Payable /
/// Cr source account. Exactly-once.
pub async fn post_payment(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let out = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            type PaymentRow = (
                String,
                Option<Uuid>,
                Option<String>,
                Option<Uuid>,
                Option<String>,
                String,
                String,
            );
            let row: Option<PaymentRow> = sqlx::query_as(
                "SELECT p.status::text, p.\"journalEntryId\", \
                        p.\"actualCost\"::text, p.\"sourceAccountId\", p.notes, \
                        a.name, to_char(p.\"paymentDate\" AT TIME ZONE 'UTC', \
                                        'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') \
                 FROM \"MarketingPayment\" p \
                 JOIN \"AdAccount\" a ON a.id=p.\"adAccountId\" \
                   AND a.tenant_id=$1::uuid \
                 WHERE p.tenant_id=$1::uuid AND p.id=$2 FOR UPDATE OF p",
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((status, journal_id, actual, source_id, notes, acct_name, pdate)) = row else {
                return Err(ApiError::not_found_msg("Payment not found"));
            };
            if status != "reconciled" {
                return Err(ApiError::conflict(
                    "Payment must be reconciled before posting",
                ));
            }
            if journal_id.is_some() {
                return Err(ApiError::conflict(
                    "Payment is already posted to accounting",
                ));
            }
            let amount = dec_text(actual.as_deref());
            if amount <= Decimal::ZERO {
                return Err(ApiError::bad("Actual cost must be set before posting"));
            }
            let (period_id, is_closed) = period_for(conn, t, &pdate)
                .await?
                .ok_or_else(|| ApiError::bad("No open financial period covers the payment date"))?;
            if is_closed {
                return Err(ApiError::bad("Financial period is closed"));
            }
            let payable = require_account(conn, t, "Marketing Payable").await?;
            let Some(source_id) = source_id else {
                return Err(ApiError::bad(
                    "Source payment account is required for posting",
                ));
            };
            let src: Option<(String, bool)> = sqlx::query_as(
                "SELECT name, \"isGroup\" FROM \"Account\" \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(source_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((src_name, src_group)) = src else {
                return Err(ApiError::bad(
                    "Source payment account is required for posting",
                ));
            };
            if src_group {
                return Err(ApiError::bad(format!(
                    "Account \"{src_name}\" is a group account and cannot be posted to"
                )));
            }
            let desc = format!(
                "Marketing threshold payment — {acct_name}{}",
                notes
                    .as_deref()
                    .map(|n| format!(" ({n})"))
                    .unwrap_or_default()
            );
            let (jid, _jno) = post_journal(
                conn,
                t,
                period_id,
                &pdate,
                &desc,
                &format!("MPAY-{}", &id.to_string()[..8]),
                (payable, "Marketing payable reduction"),
                (source_id, "Payment source"),
                amount,
            )
            .await?;
            let journal = journal_json(conn, t, jid).await?;
            sqlx::query(
                "UPDATE \"MarketingPayment\" SET \"journalEntryId\"=$3, \
                 status='reconciled', \"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2",
            )
            .bind(t)
            .bind(id)
            .bind(jid)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut updated = repo::one(conn, t, "MarketingPayment", id)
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

/// Campaign uuid embedded in a threshold journal description
/// (Node regex /campaign\s+([0-9a-f-]{36})/i).
fn campaign_in_desc(desc: &str) -> Option<String> {
    let lower = desc.to_lowercase();
    let pos = lower.find("campaign")? + "campaign".len();
    let rest = lower[pos..].trim_start();
    let cand: String = rest.chars().take(36).collect();
    (cand.len() == 36 && cand.chars().all(|c| c.is_ascii_hexdigit() || c == '-')).then_some(cand)
}

/// GET /api/marketing/payments/credit-due — lot-valued prepaid
/// credit vs Marketing Payable due, per ad account (Node shape).
pub async fn credit_due(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Query(q): Query<PageQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let filter = q.ad_account_id.as_deref().map(uuid).transpose()?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let accounts: Vec<(Uuid, String, String)> = sqlx::query_as(
                "SELECT id, name, currency FROM \"AdAccount\" \
                 WHERE tenant_id=$1::uuid AND ($2::uuid IS NULL OR id=$2) \
                 ORDER BY \"createdAt\", id",
            )
            .bind(t)
            .bind(filter)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // Ledger lots: (account, type, received, consumed, remaining, rate)
            let lots: Vec<(Uuid, String, String, String, String, String)> = sqlx::query_as(
                "SELECT \"adAccountId\", \"fundingType\"::text, \
                            \"receivedAmount\"::text, \"consumedAmount\"::text, \
                            \"remainingAmount\"::text, \"effectiveRate\"::text \
                     FROM \"MarketingFundingLedger\" WHERE tenant_id=$1::uuid",
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let campaigns: Vec<(Uuid, Uuid)> = sqlx::query_as(
                "SELECT id, \"adAccountId\" FROM \"MarketingCampaign\" \
                 WHERE tenant_id=$1::uuid",
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let campaign_to_account: HashMap<String, Uuid> = campaigns
                .into_iter()
                .map(|(c, a)| (c.to_string(), a))
                .collect();
            // Payable credit lines (threshold journals), by account name.
            let lines: Vec<(String, String)> = sqlx::query_as(
                "SELECT e.description, l.credit::text \
                 FROM \"JournalEntryLine\" l \
                 JOIN \"JournalEntry\" e ON e.id=l.\"entryId\" \
                   AND e.tenant_id=$1::uuid \
                 JOIN \"Account\" a ON a.id=l.\"accountId\" \
                   AND a.tenant_id=$1::uuid AND a.name='Marketing Payable' \
                 WHERE l.tenant_id=$1::uuid",
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut due_by_account: HashMap<Uuid, Decimal> = HashMap::new();
            for (desc, credit) in &lines {
                if let Some(camp) = campaign_in_desc(desc)
                    && let Some(acct) = campaign_to_account.get(&camp)
                {
                    *due_by_account.entry(*acct).or_default() += dec_text(Some(credit));
                }
            }
            let payments: Vec<(Uuid, Option<String>)> = sqlx::query_as(
                "SELECT \"adAccountId\", \"actualCost\"::text \
                 FROM \"MarketingPayment\" \
                 WHERE tenant_id=$1::uuid AND status='reconciled'",
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut paid_by_account: HashMap<Uuid, Decimal> = HashMap::new();
            for (acct, cost) in &payments {
                let c = dec_text(cost.as_deref());
                *paid_by_account.entry(*acct).or_default() += c;
                *due_by_account.entry(*acct).or_default() -= c;
            }
            let out: Vec<Value> = accounts
                .iter()
                .map(|(id, name, currency)| {
                    let sum = |ftype: &str, idx: usize| -> Decimal {
                        lots.iter()
                            .filter(|l| l.0 == *id && l.1 == ftype)
                            .map(|l| {
                                dec_text(Some(match idx {
                                    0 => &l.2,
                                    1 => &l.3,
                                    _ => &l.4,
                                }))
                            })
                            .sum()
                    };
                    let paid_funded = sum("paid", 0);
                    let paid_consumed = sum("paid", 1);
                    let promo_funded = sum("promotional", 0);
                    let promo_consumed = sum("promotional", 1);
                    let paid_credit = round_dp(paid_funded - paid_consumed, 2);
                    let promo_credit = round_dp(promo_funded - promo_consumed, 2);
                    let total_credit = round_dp(paid_credit + promo_credit, 2);
                    let total_paid = paid_by_account.get(id).copied().unwrap_or_default();
                    let due = round_dp(due_by_account.get(id).copied().unwrap_or_default(), 2);
                    let billed = round_dp(due + total_paid, 2);
                    let credit_value: Decimal = lots
                        .iter()
                        .filter(|l| l.0 == *id && l.1 == "paid")
                        .filter(|l| dec_text(Some(&l.4)) > Decimal::ZERO)
                        .map(|l| dec_text(Some(&l.4)) * dec_text(Some(&l.5)))
                        .sum();
                    json!({
                        "adAccountId": id, "adAccountName": name,
                        "currency": currency,
                        "paidFunded": num(paid_funded),
                        "paidConsumed": num(paid_consumed),
                        "paidCredit": num(paid_credit),
                        "promoFunded": num(promo_funded),
                        "promoConsumed": num(promo_consumed),
                        "promotionalCredit": num(promo_credit),
                        "totalFunded": num(paid_funded + promo_funded),
                        "totalConsumed": num(paid_consumed + promo_consumed),
                        "totalCredit": num(total_credit),
                        "totalPaid": num(total_paid),
                        "billed": num(billed), "due": num(due),
                        "netPosition": num(round_dp(credit_value - due, 2)),
                    })
                })
                .collect();
            Ok::<_, ApiError>(out)
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn campaign_desc_parse() {
        let id = "123e4567-e89b-12d3-a456-426614174000";
        assert_eq!(
            campaign_in_desc(&format!("Marketing threshold (unfunded) — campaign {id}")),
            Some(id.to_string())
        );
        assert_eq!(campaign_in_desc("Marketing funding — X"), None);
    }
}
