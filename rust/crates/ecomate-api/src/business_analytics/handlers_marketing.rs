//! Marketing undated fix-list. Node: `analytics-marketing.service.ts`
//! getUndated + repo `consumptionUndatedList`. Summary/campaigns
//! stay honest 501 until the recognised-cohort fetch lands.
use axum::extract::{Extension, Query, State};
use ecomate_db::with_tenant;
use ecomate_domain::analytics::iso_string;
use serde_json::json;
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

use super::context::{build_meta, number, resolve};
use super::dto::{ApiError, FilterQuery, HandlerResult, pagination, reject_p8, validate};
use super::handlers::{BusinessAnalyticsState, read_opts, respond, tenant_uuid};
use super::repo::{count_text, dec, epoch_ms, int_opt, text};
use crate::tenant_middleware::TenantContext;

const ALLOCATED_AT_NOTE: &str = "allocatedAt and calculatedAt are never financial dates — shown as reference only, excluded from every total.";
const UNDATED_ALLOCATED_AT_CAPTION: &str =
    "allocatedAt reference only — not a financial period date";

async fn undated_page(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    skip: i64,
    take: i64,
) -> Result<(i64, rust_decimal::Decimal, Vec<serde_json::Value>), ApiError> {
    let agg = sqlx::query(
        "SELECT COUNT(*)::text AS count, SUM(mc.\"calculatedCost\")::text AS total \
         FROM \"MarketingConsumption\" mc \
         WHERE mc.tenant_id = $1::uuid AND mc.\"spendDate\" IS NULL",
    )
    .bind(tenant_id)
    .fetch_one(&mut *conn)
    .await?;
    let rows = sqlx::query(AssertSqlSafe(format!(
        "SELECT mc.id, mc.\"campaignId\" AS \"campaignId\", \
         mc.\"calculatedCost\"::text AS \"calculatedCost\", mc.source, \
         {} AS \"allocatedAtMs\", camp.name AS \"campName\" \
         FROM \"MarketingConsumption\" mc \
         LEFT JOIN \"MarketingCampaign\" camp ON camp.id = mc.\"campaignId\" \
         AND camp.tenant_id = $1::uuid \
         WHERE mc.tenant_id = $1::uuid AND mc.\"spendDate\" IS NULL \
         ORDER BY mc.\"allocatedAt\" DESC, mc.id ASC LIMIT $2 OFFSET $3",
        epoch_ms("mc.\"allocatedAt\"")
    )))
    .bind(tenant_id)
    .bind(take)
    .bind(skip)
    .fetch_all(&mut *conn)
    .await?;
    let values = rows
        .iter()
        .map(|r| {
            json!({
                "id": text(r, "id"),
                "campaignId": text(r, "campaignId"),
                "campaignName": text(r, "campName"),
                "calculatedCost": number(dec(r, "calculatedCost")),
                "source": text(r, "source"),
                "allocatedAt": int_opt(r, "allocatedAtMs").map(iso_string),
                "allocatedAtCaption": UNDATED_ALLOCATED_AT_CAPTION,
                "estimatedReference": {
                    "label": UNDATED_ALLOCATED_AT_CAPTION,
                    "excludedFromTotal": true,
                },
            })
        })
        .collect();
    Ok((count_text(&agg, "count"), dec(&agg, "total"), values))
}

/// GET /api/business-analytics/marketing/undated
pub async fn marketing_undated(
    State(state): State<BusinessAnalyticsState>,
    ctx_ext: Option<Extension<TenantContext>>,
    Query(q): Query<FilterQuery>,
) -> HandlerResult {
    validate(&q)?;
    reject_p8(&q)?;
    let (page, page_size) = pagination(&q)?;
    let tenant_id = tenant_uuid(&ctx_ext)?;
    let ctx = resolve(&q)?;
    let (total, total_amount, rows) = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(
            async move { undated_page(conn, tenant_id, (page - 1) * page_size, page_size).await },
        )
    })
    .await?;
    let total_pages = ((total + page_size - 1) / page_size).max(1);
    let data = json!({
        "rows": rows,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
        "totalAmount": number(total_amount),
        "undatedRows": total,
        "fixActions": [
            {"label": "Resync spend", "href": "/op/marketing/spend-snapshots"},
            {"label": "Replay allocations", "href": "/op/marketing/attribution"},
        ],
        "allocatedAtNote": ALLOCATED_AT_NOTE,
    });
    let meta = build_meta(
        &ctx,
        &q,
        json!({"marketing": {
            "datedRows": 0,
            "undatedRows": total,
            "datedAmount": 0,
            "undatedAmount": number(total_amount),
        }}),
        if total > 0 { "unavailable" } else { "actual" },
        json!({"vipMinLifetimeRecognisedOrders": 5}),
        "P&L cost spendDate; source/channel/segment revenue Delivered transition; campaign tree insight date + Order.createdAt + spendDate; allocation insights calculatedAt",
    );
    respond(data, meta)
}
