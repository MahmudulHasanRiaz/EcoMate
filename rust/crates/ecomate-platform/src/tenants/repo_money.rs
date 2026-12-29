//! Change-plan money SQL (Node tenants.money.drizzle.ts
//! changePlanRow). Exact integer poisha end to end; DB decimals
//! travel as ::text. Metered close-out is prepared pre-tx
//! (crate::metered) and verified against the locked subscription
//! before any write; the usage invoice mints in this tx.

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::pure::{
    ChangePlan, add_interval_ms, coupon_discount_poisha, iso_ms, parse_poisha, proration_poisha,
    wall_ms, whole_days_between,
};
use super::repo::{db_err, tenant_json, uuid_from_text};
use super::repo_invoice::{MintLine, insert_credit_note, mint_invoice, poisha_number};
use super::repo_lifecycle::{bad, conflict, tenant_not_found};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

struct SubscriptionSnap {
    id: Uuid,
    plan_version_id: Uuid,
    status: String,
    period_start_ms: i64,
    period_end_ms: i64,
    old_price_text: String,
    old_currency: String,
    old_plan_name: String,
    old_pricing: Value,
}

#[allow(clippy::type_complexity)]
async fn read_subscription(
    conn: &mut PgConnection,
    tenant_id: Uuid,
) -> Result<Option<SubscriptionSnap>, ApiError> {
    let row: Option<(
        String,
        String,
        String,
        i64,
        i64,
        String,
        String,
        Value,
        String,
    )> = sqlx::query_as(
        r#"SELECT s.id, s."planVersionId", s.status::text,
             (extract(epoch from (s."currentPeriodStart" AT TIME ZONE 'UTC')) * 1000)::bigint,
             (extract(epoch from (s."currentPeriodEnd" AT TIME ZONE 'UTC')) * 1000)::bigint,
             pv.price::text, pv.currency, pv.pricing, p.name
           FROM "Subscription" s
           JOIN "PlanVersion" pv ON pv.id::text = s."planVersionId"::text
           JOIN "Plan" p ON p.id::text = pv."planId"::text
           WHERE s."tenantId"::text = $1::text LIMIT 1"#,
    )
    .bind(tenant_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    match row {
        None => Ok(None),
        Some((id, pv, status, start, end, price, currency, pricing, name)) => {
            Ok(Some(SubscriptionSnap {
                id: uuid_from_text(&id)?,
                plan_version_id: uuid_from_text(&pv)?,
                status,
                period_start_ms: start,
                period_end_ms: end,
                old_price_text: price,
                old_currency: currency,
                old_plan_name: name,
                old_pricing: pricing,
            }))
        }
    }
}

struct KeptAddOn {
    id: Uuid,
    name: String,
    price_poisha: i128,
    currency: String,
}

/// Node applyTrialAddOnSelectionRow.
async fn apply_trial_selection(
    conn: &mut PgConnection,
    subscription_id: Uuid,
    keep_ids: &[Uuid],
    now: i64,
) -> Result<(Vec<KeptAddOn>, Vec<Uuid>), ApiError> {
    let rows: Vec<(String, Option<i64>, String, String, String)> = sqlx::query_as(
        r#"SELECT sa."addOnId",
             (extract(epoch from (sa."confirmedAt" AT TIME ZONE 'UTC')) * 1000)::bigint,
             a.name, a.price::text, a.currency
           FROM "SubscriptionAddOn" sa JOIN "AddOn" a ON a.id::text = sa."addOnId"::text
           WHERE sa."subscriptionId" = $1 AND sa."trialGranted" = true
             AND sa."endedAt" IS NULL
           ORDER BY sa."startedAt" ASC, sa.id ASC"#,
    )
    .bind(subscription_id.to_string())
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut kept: Vec<KeptAddOn> = Vec::new();
    let mut dropped: Vec<Uuid> = Vec::new();
    let mut to_confirm: Vec<Uuid> = Vec::new();
    for (add_on_id, confirmed_at, name, price, currency) in rows {
        let add_on_id = uuid_from_text(&add_on_id)?;
        if keep_ids.contains(&add_on_id) {
            if confirmed_at.is_none() {
                to_confirm.push(add_on_id);
            }
            kept.push(KeptAddOn {
                id: add_on_id,
                name,
                price_poisha: parse_poisha(&price).unwrap_or(0),
                currency,
            });
        } else {
            dropped.push(add_on_id);
        }
    }
    if !to_confirm.is_empty() {
        sqlx::query(
            r#"UPDATE "SubscriptionAddOn" SET "confirmedAt" = $1::timestamp
               WHERE "subscriptionId" = $2 AND "addOnId" = ANY($3)
                 AND "confirmedAt" IS NULL"#,
        )
        .bind(wall_ms(now))
        .bind(subscription_id.to_string())
        .bind(to_confirm.iter().map(|v| v.to_string()).collect::<Vec<_>>())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    if !dropped.is_empty() {
        sqlx::query(
            r#"UPDATE "SubscriptionAddOn" SET "endedAt" = $1::timestamp
               WHERE "subscriptionId" = $2 AND "addOnId" = ANY($3)
                 AND "endedAt" IS NULL"#,
        )
        .bind(wall_ms(now))
        .bind(subscription_id.to_string())
        .bind(dropped.iter().map(|v| v.to_string()).collect::<Vec<_>>())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok((kept, dropped))
}

fn kept_json(kept: &[KeptAddOn]) -> Value {
    Value::Array(
        kept.iter()
            .map(|a| {
                json!({
                    "id": a.id, "name": a.name,
                    "price": poisha_number(a.price_poisha),
                    "currency": a.currency,
                })
            })
            .collect(),
    )
}

/// Coupon validate (Node validateCouponRow; allowExpired parity).
#[allow(clippy::type_complexity)]
async fn validate_coupon(
    conn: &mut PgConnection,
    code: &str,
    tenant_id: Uuid,
    plan_id: &str,
) -> Result<(String, String, String), ApiError> {
    let normalized = code.trim().to_uppercase();
    if normalized.is_empty() {
        return Err(bad("Coupon code is required"));
    }
    let row: Option<(
        String,
        String,
        String,
        Option<Value>,
        Option<i64>,
        i64,
        bool,
    )> = sqlx::query_as(
        r#"SELECT id, type::text, value::text, "planIds",
                 "maxRedemptions", "redeemedCount", "isActive"
               FROM "Coupon" WHERE code = $1 LIMIT 1"#,
    )
    .bind(&normalized)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (id, coupon_type, value, plan_ids, max_redemptions, redeemed, is_active) =
        row.ok_or_else(|| ApiError::not_found("Coupon code"))?;
    if !is_active {
        return Err(bad("This coupon is not active"));
    }
    if let Some(max) = max_redemptions
        && redeemed >= max
    {
        return Err(bad("This coupon has reached its redemption limit"));
    }
    let plan_list: Vec<String> = plan_ids
        .as_ref()
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if !plan_list.is_empty() && !plan_list.iter().any(|p| p == plan_id) {
        return Err(bad("This coupon does not apply to this plan"));
    }
    let already: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "CouponRedemption"
           WHERE "couponId" = $1 AND "tenantId"::text = $2::text LIMIT 1"#,
    )
    .bind(&id)
    .bind(tenant_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if already.is_some() {
        return Err(conflict("This tenant has already redeemed this coupon"));
    }
    Ok((id, coupon_type, value))
}

/// Whole change-plan op in the caller's write tx. Returns the
/// Node service return shape + slug (refresh push post-commit).
#[allow(clippy::type_complexity)]
pub async fn change_plan(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    dto: &ChangePlan,
    prepared: &crate::metered::Prepared,
) -> Result<(Value, String, bool), ApiError> {
    let now = prepared.now_ms;
    let tenant: Option<(Value, String, Option<String>)> = {
        let sql = format!(
            r#"SELECT {} AS j, t.slug, t."planVersionId"
               FROM "Tenant" t WHERE t.id = $1 LIMIT 1"#,
            tenant_json()
        );
        sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(tenant_id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?
    };
    let (tenant, slug, _before_pv) = tenant.ok_or_else(tenant_not_found)?;
    let version: Option<(
        String,
        String,
        String,
        String,
        Option<i64>,
        Value,
        Value,
        Option<i64>,
        String,
        String,
    )> = sqlx::query_as(
        r#"SELECT pv.id, pv."planId", pv.price::text, pv.interval::text,
             pv."intervalDays", to_jsonb(pv.features), pv.limits,
             (extract(epoch from (pv."archivedAt" AT TIME ZONE 'UTC')) * 1000)::bigint,
             p.name, p.slug
           FROM "PlanVersion" pv JOIN "Plan" p ON p.id::text = pv."planId"::text
           WHERE pv.id = $1 LIMIT 1"#,
    )
    .bind(dto.plan_version_id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (
        pv_id,
        plan_id,
        price_text,
        interval,
        interval_days,
        features,
        limits,
        archived,
        plan_name,
        plan_slug,
    ) = version.ok_or_else(|| ApiError::not_found("Plan version"))?;
    if archived.is_some() {
        return Err(bad("This plan version is archived"));
    }
    let subscription = read_subscription(conn, tenant_id).await?;
    if dto.effective_at == "next_period" && dto.coupon_code.is_some() {
        return Err(bad(
            "A coupon plan change must apply immediately, not next period",
        ));
    }
    if dto.effective_at == "next_period" {
        match &subscription {
            None => {
                return Err(bad(
                    "This tenant has no subscription to schedule a plan change for",
                ));
            }
            Some(s) if s.status == "CANCELLED" => {
                return Err(bad("This subscription is cancelled"));
            }
            _ => {}
        }
    }
    // Lock + snapshot verify (Node lockForPlanChange parity).
    if let Some(s) = &subscription {
        sqlx::query(r#"SELECT id FROM "Subscription" WHERE id = $1 FOR UPDATE"#)
            .bind(s.id.to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        let fresh = read_subscription(conn, tenant_id).await?;
        let drifted = match &fresh {
            None => true,
            Some(f) => {
                f.id != s.id
                    || f.plan_version_id != s.plan_version_id
                    || f.status != s.status
                    || f.period_start_ms != s.period_start_ms
                    || f.period_end_ms != s.period_end_ms
            }
        };
        if drifted {
            return Err(conflict(
                "Subscription changed while the plan change was being prepared — please retry",
            ));
        }
    }
    // Metered close-out verification against locked state.
    let mint_usage = {
        let required_now = match &subscription {
            Some(s) => crate::metered::close_out_required(
                &dto.effective_at,
                &s.old_pricing,
                &s.status,
                s.period_end_ms,
                now,
            ),
            None => false,
        };
        let locked = subscription.as_ref().map(|s| {
            (
                s.id.to_string(),
                s.plan_version_id.to_string(),
                s.period_start_ms,
                s.period_end_ms,
            )
        });
        crate::metered::check_locked(
            Some(prepared),
            required_now,
            locked
                .as_ref()
                .map(|(id, pv, start, end)| (id.as_str(), pv.as_str(), *start, *end)),
        )?
    };
    if subscription.is_none() {
        sqlx::query(r#"SELECT id FROM "Tenant" WHERE id = $1 FOR UPDATE"#)
            .bind(tenant_id.to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
    }

    if dto.effective_at == "next_period"
        && let Some(s) = &subscription
    {
        sqlx::query(
            r#"UPDATE "Subscription" SET "pendingPlanVersionId" = $1,
                 "pendingPlanEffectiveAt" = $2::timestamp,
                 "updatedAt" = $3::timestamp WHERE id = $4"#,
        )
        .bind(&pv_id)
        .bind(wall_ms(s.period_end_ms))
        .bind(wall_ms(now))
        .bind(s.id.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        let kept = match &dto.keep_add_on_ids {
            Some(ids) => apply_trial_selection(conn, s.id, ids, now).await?.0,
            None => Vec::new(),
        };
        let mut out = tenant;
        if let Some(obj) = out.as_object_mut() {
            obj.insert("pendingPlanVersionId".into(), json!(pv_id));
            obj.insert(
                "pendingPlanEffectiveAt".into(),
                json!(iso_ms(s.period_end_ms)),
            );
            obj.insert("keptAddOns".into(), kept_json(&kept));
        }
        return Ok((out, slug, false));
    }

    // Immediate.
    let trial_selection = match (&dto.keep_add_on_ids, &subscription) {
        (Some(ids), Some(s)) => Some(apply_trial_selection(conn, s.id, ids, now).await?),
        _ => None,
    };
    let mut proration: i128 = 0;
    if let Some(s) = &subscription
        && s.status != "TRIAL"
        && parse_poisha(&s.old_price_text).unwrap_or(0) > 0
        && s.period_end_ms > now
    {
        let total_days = whole_days_between(s.period_start_ms, s.period_end_ms).max(1);
        let unused_days = whole_days_between(now, s.period_end_ms);
        proration = proration_poisha(&s.old_price_text, unused_days, total_days);
        if proration > 0 {
            insert_credit_note(
                conn,
                tenant_id,
                proration,
                &s.old_currency,
                &format!(
                    "Proration credit — plan change from {} to {}",
                    s.old_plan_name, plan_name
                ),
                None,
                now,
            )
            .await?;
        }
    }
    // Immediate change from TRIAL to a non-trial plan converts:
    // trial ends now, status ACTIVE, fresh period (paid.rs
    // conversion shape). Changing within the trial plan keeps
    // the trial running.
    let converts_trial =
        subscription.as_ref().is_some_and(|s| s.status == "TRIAL") && plan_slug != "trial";
    let period_start = now;
    let period_end = add_interval_ms(period_start, &interval, interval_days);
    let sql = format!(
        r#"UPDATE "Tenant" AS t SET "planVersionId" = $1,
             status = CASE WHEN $4 THEN 'ACTIVE'::"TenantStatus" ELSE t.status END,
             "trialEndsAt" = CASE WHEN $4 THEN NULL ELSE t."trialEndsAt" END,
             "graceEndsAt" = CASE WHEN $4 THEN NULL ELSE t."graceEndsAt" END,
             "suspendedAt" = CASE WHEN $4 THEN NULL ELSE t."suspendedAt" END,
             "currentPeriodStart" = CASE WHEN $4 THEN $5::timestamp
                                          ELSE t."currentPeriodStart" END,
             "currentPeriodEnd" = CASE WHEN $4 THEN $6::timestamp
                                        ELSE t."currentPeriodEnd" END,
             "updatedAt" = $2::timestamp WHERE t.id = $3
           RETURNING {} AS j"#,
        tenant_json()
    );
    let updated: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(&pv_id)
        .bind(wall_ms(now))
        .bind(tenant_id.to_string())
        .bind(converts_trial)
        .bind(wall_ms(period_start))
        .bind(wall_ms(period_end))
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut invoice = Value::Null;
    if let Some(s) = &subscription {
        let snapshot = json!({
            "features": features, "limits": limits,
            "changedAt": iso_ms(now),
        });
        if s.status == "TRIAL" && !converts_trial {
            sqlx::query(
                r#"UPDATE "Subscription" SET "planVersionId" = $1,
                     "pendingPlanVersionId" = NULL,
                     "pendingPlanEffectiveAt" = NULL,
                     "entitlementsSnapshot" = $2::jsonb,
                     "updatedAt" = $3::timestamp WHERE id = $4"#,
            )
            .bind(&pv_id)
            .bind(snapshot.to_string())
            .bind(wall_ms(now))
            .bind(s.id.to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        } else {
            sqlx::query(
                r#"UPDATE "Subscription" SET "planVersionId" = $1,
                     status = CASE WHEN $7 THEN 'ACTIVE'::"SubscriptionStatus"
                                   ELSE status END,
                     "trialEndsAt" = CASE WHEN $7 THEN NULL ELSE "trialEndsAt" END,
                     "cancelAtPeriodEnd" = CASE WHEN $7 THEN false
                                                 ELSE "cancelAtPeriodEnd" END,
                     "canceledAt" = CASE WHEN $7 THEN NULL ELSE "canceledAt" END,
                     "endedAt" = CASE WHEN $7 THEN NULL ELSE "endedAt" END,
                     "pendingPlanVersionId" = NULL,
                     "pendingPlanEffectiveAt" = NULL,
                     "currentPeriodStart" = $2::timestamp,
                     "currentPeriodEnd" = $3::timestamp,
                     "entitlementsSnapshot" = $4::jsonb,
                     "updatedAt" = $5::timestamp WHERE id = $6"#,
            )
            .bind(&pv_id)
            .bind(wall_ms(period_start))
            .bind(wall_ms(period_end))
            .bind(snapshot.to_string())
            .bind(wall_ms(now))
            .bind(s.id.to_string())
            .bind(converts_trial)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
            let mut lines: Vec<MintLine> = Vec::new();
            let price_poisha = parse_poisha(&price_text).unwrap_or(0);
            if price_poisha > 0 {
                lines.push(MintLine {
                    description: format!("{plan_name} subscription — plan change"),
                    quantity: 1,
                    unit_price_poisha: price_poisha,
                });
            }
            if let Some((kept, _)) = &trial_selection {
                for add_on in kept {
                    if add_on.price_poisha > 0 {
                        lines.push(MintLine {
                            description: format!("{} add-on — monthly", add_on.name),
                            quantity: 1,
                            unit_price_poisha: add_on.price_poisha,
                        });
                    }
                }
            }
            if !lines.is_empty() {
                let mut discount: i128 = 0;
                let mut coupon_id: Option<String> = None;
                if let Some(code) = &dto.coupon_code {
                    let (id, coupon_type, value) =
                        validate_coupon(conn, code, tenant_id, &plan_id).await?;
                    coupon_id = Some(id);
                    let subtotal: i128 = lines
                        .iter()
                        .map(|l| l.unit_price_poisha * i128::from(l.quantity.max(1)))
                        .sum();
                    discount = coupon_discount_poisha(&coupon_type, &value, subtotal);
                }
                let tax_rate = prepared.tax_rate_text.clone();
                let tax_inclusive = prepared.tax_inclusive;
                let metadata = match &dto.coupon_code {
                    Some(code) => json!({"couponCode": code.trim().to_uppercase()}),
                    None => json!({}),
                };
                invoice = mint_invoice(
                    conn,
                    tenant_id,
                    Some(s.id),
                    &lines,
                    discount,
                    &metadata,
                    Some(period_start),
                    Some(period_end),
                    &tax_rate,
                    tax_inclusive,
                    now,
                    "SUBSCRIPTION",
                    None,
                )
                .await?;
                if let Some(coupon_id) = coupon_id {
                    let invoice_id = invoice
                        .get("id")
                        .and_then(Value::as_str)
                        .and_then(|v| v.parse::<Uuid>().ok())
                        .ok_or_else(|| ApiError(HttpError::internal()))?;
                    sqlx::query(
                        r#"INSERT INTO "CouponRedemption"
                             (id, "couponId", "tenantId", "invoiceId", "createdAt")
                           VALUES ($1,$2,$3,$4,$5::timestamp)"#,
                    )
                    .bind(Uuid::new_v4().to_string())
                    .bind(&coupon_id)
                    .bind(tenant_id.to_string())
                    .bind(invoice_id.to_string())
                    .bind(wall_ms(now))
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    sqlx::query(
                        r#"UPDATE "Coupon" SET "redeemedCount" = "redeemedCount" + 1,
                             "updatedAt" = $1::timestamp WHERE id = $2"#,
                    )
                    .bind(wall_ms(now))
                    .bind(&coupon_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(db_err)?;
                }
            }
        }
    }
    let mut usage_invoice = Value::Null;
    if mint_usage
        && let Some(close_out) = &prepared.close_out
        && subscription.is_some()
    {
        let lines: Vec<MintLine> = close_out
            .lines
            .iter()
            .map(|line| MintLine {
                description: line.description.clone(),
                quantity: 1,
                unit_price_poisha: line.unit_price_poisha,
            })
            .collect();
        usage_invoice = mint_invoice(
            conn,
            tenant_id,
            None,
            &lines,
            0,
            &close_out.trace,
            Some(close_out.period_start_ms),
            Some(now),
            &prepared.tax_rate_text,
            prepared.tax_inclusive,
            now,
            "METERED",
            Some(&format!(
                "Metered close-out — plan change from {} to {}",
                close_out.old_plan_name, plan_name
            )),
        )
        .await?;
    }
    let kept = trial_selection
        .as_ref()
        .map(|(kept, _)| kept_json(kept))
        .unwrap_or_else(|| json!([]));
    let mut out = updated.0;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("prorationCredit".into(), poisha_number(proration));
        obj.insert("invoice".into(), invoice);
        obj.insert("usageInvoice".into(), usage_invoice);
        obj.insert("keptAddOns".into(), kept);
    }
    Ok((out, slug, true))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    /// Console plan change TRIAL -> non-trial plan must convert
    /// (ACTIVE, trialEndsAt NULL, fresh period), not leave the
    /// tenant in Trial forever. Trial -> trial plan keeps trial.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    async fn pg_plan_change_converts_trial() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        let tenant = Uuid::new_v4();
        let trial_pv = Uuid::new_v4();
        let free_pv = Uuid::new_v4();
        let sub = Uuid::new_v4();
        for stmt in [
            "CREATE TYPE pg_temp.\"TenantStatus\" AS ENUM ('TRIAL','ACTIVE')".to_string(),
            "CREATE TYPE pg_temp.\"SubscriptionStatus\" AS ENUM ('TRIAL','ACTIVE')".to_string(),
            "CREATE TEMP TABLE \"Tenant\" (id text, slug text, name text, \
             status \"TenantStatus\", \"isSystem\" bool, \"ownerEmail\" text, \
             \"ownerPhone\" text, \"mediaRetentionDays\" int, \"planVersionId\" text, \
             \"trialEndsAt\" timestamp, \"currentPeriodStart\" timestamp, \
             \"currentPeriodEnd\" timestamp, \"graceEndsAt\" timestamp, \
             \"suspendedAt\" timestamp, \"deletedAt\" timestamp, \
             \"createdAt\" timestamp, \"updatedAt\" timestamp)"
                .to_string(),
            "CREATE TEMP TABLE \"Plan\" (id text, name text, slug text)".to_string(),
            "CREATE TEMP TABLE \"PlanVersion\" (id text, \"planId\" text, price numeric, \
             currency text, interval text, \"intervalDays\" int, features text[], \
             limits jsonb, pricing jsonb, \"archivedAt\" timestamp)"
                .to_string(),
            "CREATE TEMP TABLE \"Subscription\" (id text, \"tenantId\" text, \
             \"planVersionId\" text, status \"SubscriptionStatus\", \
             \"currentPeriodStart\" timestamp, \"currentPeriodEnd\" timestamp, \
             \"trialEndsAt\" timestamp, \"pendingPlanVersionId\" text, \
             \"pendingPlanEffectiveAt\" timestamp, \"entitlementsSnapshot\" jsonb, \
             \"cancelAtPeriodEnd\" bool, \"canceledAt\" timestamp, \
             \"endedAt\" timestamp, \"updatedAt\" timestamp)"
                .to_string(),
            "INSERT INTO \"Plan\" VALUES ('p-trial','Trial','trial'),('p-free','Free','free')"
                .to_string(),
            format!(
                "INSERT INTO \"PlanVersion\" VALUES \
                 ('{trial_pv}','p-trial',0,'BDT','MONTHLY',NULL,ARRAY[]::text[],'{{}}','{{}}',NULL),\
                 ('{free_pv}','p-free',0,'BDT','MONTHLY',NULL,ARRAY[]::text[],'{{}}','{{}}',NULL)"
            ),
            format!(
                "INSERT INTO \"Tenant\" VALUES ('{tenant}','t1','T1','TRIAL',false,\
                 'o@example.com',NULL,NULL,'{trial_pv}','2027-01-01','2026-12-01',\
                 '2027-01-01',NULL,NULL,NULL,'2026-12-01','2026-12-01')"
            ),
            format!(
                "INSERT INTO \"Subscription\" VALUES ('{sub}','{tenant}','{trial_pv}',\
                 'TRIAL','2026-12-01','2027-01-01','2027-01-01',NULL,NULL,NULL,\
                 false,NULL,NULL,'2026-12-01')"
            ),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt.as_str()))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let prepared = crate::metered::Prepared {
            now_ms: 1_767_225_600_000, // 2026-01-01T00:00:00Z
            required: false,
            close_out: None,
            snapshot: None,
            tax_rate_text: "0".into(),
            tax_inclusive: false,
        };
        let dto = ChangePlan {
            plan_version_id: free_pv,
            effective_at: "immediate".into(),
            keep_add_on_ids: None,
            coupon_code: None,
        };
        let (out, _slug, _changed) = change_plan(&mut conn, tenant, &dto, &prepared)
            .await
            .expect("change plan");
        assert_eq!(out["status"], "ACTIVE");
        assert!(out["trialEndsAt"].is_null());
        let row: (String, bool, String, bool) = sqlx::query_as(
            "SELECT status::text, \"trialEndsAt\" IS NULL, \"planVersionId\", \
             \"currentPeriodStart\" = '2026-01-01'::timestamp FROM \"Subscription\"",
        )
        .fetch_one(&mut conn)
        .await
        .expect("sub row");
        assert_eq!(row.0, "ACTIVE");
        assert!(row.1);
        assert_eq!(row.2, free_pv.to_string());
        assert!(row.3);
    }
}
