//! Reconciliation independent reads. Node:
//! `analytics-reconciliation.service.ts` candidate/expense/
//! consumption/allocation aggregates (checker ≠ checked paths).
use ecomate_db::with_tenant;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{HashMap, HashSet};

use super::cohort::{
    CodSettlement, CohortMode, OrderRow, fetch_cash, fetch_orders, load_settlements,
};
use super::dto::{ApiError, FilterQuery};
use super::handlers::{BusinessAnalyticsState, read_opts};
use super::handlers_fulfillment::{compute_fulfillment, settle_order};
use super::metric::resolve_revenue_event;
use super::repo::{dec, epoch_ms, text, ts};

pub(crate) type ReconPayload = (
    Vec<OrderRow>,
    Vec<OrderRow>,
    Decimal,
    Value,
    HashMap<String, CodSettlement>,
    Vec<Value>,
    Vec<(Option<String>, Option<String>)>,
    Vec<Value>,
    Decimal,
    Vec<(Option<String>, i64)>,
    Vec<(Option<String>, Decimal, i64)>,
    HashMap<String, Option<String>>,
    HashMap<String, String>,
    Option<HashSet<String>>,
);

pub(crate) async fn fetch_payload(
    state: &BusinessAnalyticsState,
    tenant_id: uuid::Uuid,
    q: &FilterQuery,
    start: i64,
    end: i64,
) -> Result<ReconPayload, ApiError> {
    with_tenant(&state.db, tenant_id, read_opts(), |conn| {
    let q = q.clone();
    Box::pin(async move {
        let candidates = fetch_orders(conn, tenant_id, &q, CohortMode::All, start, end).await?;
        let recognised = fetch_orders(
            conn,
            tenant_id,
            &q,
            CohortMode::Recognised,
            start,
            end,
        )
        .await?;
        let cash = fetch_cash(conn, tenant_id, &q, start, end).await?;
        let paid_total: Decimal = cash.iter().map(|p| p.amount).sum();
        // fulfillment rows
        let cohort: Vec<OrderRow> = recognised
            .iter()
            .filter(|o| {
                let rev = resolve_revenue_event(
                    &o.timeline,
                    o.dispatch_delivered_at_ms,
                    &o.status_name,
                );
                rev.recognised
                    && rev.revenue_date_ms.is_some_and(|at| at >= start && at <= end)
            })
            .cloned()
            .collect();
        let cod: Vec<OrderRow> = cohort
            .iter()
            .filter(|o| o.payment_option_type.as_deref() == Some("CASH_ON_DELIVERY"))
            .cloned()
            .collect();
        let settlements = load_settlements(conn, tenant_id, &cod).await?;
        let ful_rows: Vec<Value> = cohort
            .iter()
            .map(|o| settle_order(o, settlements.get(&o.id)))
            .collect();
        let fulfillment = compute_fulfillment(&ful_rows);
        // COD leak scan settlements over all candidates
        let all_cod: Vec<OrderRow> = candidates
            .iter()
            .filter(|o| o.payment_option_type.as_deref() == Some("CASH_ON_DELIVERY"))
            .cloned()
            .collect();
        let all_settlements = load_settlements(conn, tenant_id, &all_cod).await?;
        // expenses in range (recon shape)
        let expense_rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT e.amount::text AS amount, e.\"taxAmount\"::text AS tax, \
             {} AS date_ms, e.\"sourceType\" AS source_type, cat.slug AS slug \
             FROM \"Expense\" e \
             LEFT JOIN \"ExpenseCategory\" cat ON cat.id = e.\"categoryId\" AND cat.tenant_id = $1::uuid \
             WHERE e.tenant_id = $1::uuid \
             AND e.\"expenseDate\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
             AND e.\"expenseDate\" <= ($3::timestamptz AT TIME ZONE 'UTC')",
            epoch_ms("e.\"expenseDate\"")
        )))
        .bind(tenant_id)
        .bind(ts(start))
        .bind(ts(end))
        .fetch_all(&mut *conn)
        .await?;
        let categories = sqlx::query(
            "SELECT cat.name, cat.slug FROM \"ExpenseCategory\" cat \
             WHERE cat.tenant_id = $1::uuid",
        )
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await?;
        // consumptions all-time identity
        let cons = sqlx::query(
            "SELECT mc.\"calculatedCost\"::text AS cost, \
             (mc.\"spendDate\" IS NOT NULL) AS dated, mc.\"campaignId\" AS camp, \
             count(*)::bigint AS rows FROM \"MarketingConsumption\" mc \
             WHERE mc.tenant_id = $1::uuid \
             GROUP BY mc.\"calculatedCost\", mc.\"spendDate\", mc.\"campaignId\"",
        )
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await?;
        let alloc_total = sqlx::query(
            "SELECT coalesce(sum(mca.\"allocatedCost\"),0)::text AS total \
             FROM \"MarketingCostAllocation\" mca \
             JOIN \"Order\" o ON o.id = mca.\"orderId\" AND o.tenant_id = $1::uuid \
             WHERE mca.tenant_id = $1::uuid AND o.\"trashedAt\" IS NULL \
             AND mca.\"calculatedAt\" >= ($2::timestamptz AT TIME ZONE 'UTC') \
             AND mca.\"calculatedAt\" <= ($3::timestamptz AT TIME ZONE 'UTC')",
        )
        .bind(tenant_id)
        .bind(ts(start))
        .bind(ts(end))
        .fetch_one(&mut *conn)
        .await?;
        let alloc_by_campaign = sqlx::query(
            "SELECT mca.\"campaignId\" AS camp, count(*)::bigint AS rows \
             FROM \"MarketingCostAllocation\" mca \
             WHERE mca.tenant_id = $1::uuid GROUP BY mca.\"campaignId\"",
        )
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await?;
        let pmc = sqlx::query(
            "SELECT pmc.\"allocationId\" AS alloc, \
             coalesce(sum(pmc.\"marketingCost\"),0)::text AS total, \
             count(*)::bigint AS rows FROM \"ProductMarketingCost\" pmc \
             WHERE pmc.tenant_id = $1::uuid GROUP BY pmc.\"allocationId\"",
        )
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await?;
        let alloc_campaign = sqlx::query(
            "SELECT mca.id, mca.\"campaignId\" AS camp \
             FROM \"MarketingCostAllocation\" mca WHERE mca.tenant_id = $1::uuid",
        )
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await?;
        let campaign_names = sqlx::query(
            "SELECT mc.id, mc.name FROM \"MarketingCampaign\" mc \
             WHERE mc.tenant_id = $1::uuid",
        )
        .bind(tenant_id)
        .fetch_all(&mut *conn)
        .await?;
        // products aggregates (search scope)
        let search_ids = match q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(search) => {
                let pattern = format!(
                    "%{}%",
                    search.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
                );
                let rows = sqlx::query(
                    "SELECT pr.id FROM \"Product\" pr WHERE pr.tenant_id = $1::uuid \
                     AND pr.name ILIKE $2",
                )
                .bind(tenant_id)
                .bind(pattern)
                .fetch_all(&mut *conn)
                .await?;
                Some(rows.iter().filter_map(|r| text(r, "id")).collect::<HashSet<String>>())
            }
            None => None,
        };
        Ok::<_, ApiError>((
            candidates,
            recognised,
            paid_total,
            fulfillment,
            all_settlements,
            expense_rows
                .iter()
                .map(|r| {
                    json!({
                        "amount": text(r, "amount"), "tax": text(r, "tax"),
                        "dateMs": r.try_get::<Option<i64>, _>("date_ms").ok().flatten(),
                        "sourceType": text(r, "source_type"), "slug": text(r, "slug"),
                    })
                })
                .collect::<Vec<_>>(),
            categories
                .iter()
                .map(|r| (text(r, "name"), text(r, "slug")))
                .collect::<Vec<_>>(),
            cons.iter()
                .map(|r| {
                    json!({
                        "cost": text(r, "cost"),
                        "dated": r.try_get::<Option<bool>, _>("dated").ok().flatten(),
                        "camp": text(r, "camp"),
                        "rows": r.try_get::<Option<i64>, _>("rows").ok().flatten(),
                    })
                })
                .collect::<Vec<_>>(),
            dec(&alloc_total, "total"),
            alloc_by_campaign
                .iter()
                .map(|r| {
                    (
                        text(r, "camp"),
                        r.try_get::<Option<i64>, _>("rows").ok().flatten().unwrap_or(0),
                    )
                })
                .collect::<Vec<_>>(),
            pmc.iter()
                .map(|r| {
                    (
                        text(r, "alloc"),
                        dec(r, "total"),
                        r.try_get::<Option<i64>, _>("rows").ok().flatten().unwrap_or(0),
                    )
                })
                .collect::<Vec<_>>(),
            alloc_campaign
                .iter()
                .filter_map(|r| Some((text(r, "id")?, text(r, "camp"))))
                .collect::<HashMap<_, _>>(),
            campaign_names
                .iter()
                .filter_map(|r| Some((text(r, "id")?, text(r, "name")?)))
                .collect::<HashMap<_, _>>(),
            search_ids,
        ))
    })
})
.await
}
