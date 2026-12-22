//! Order filter SQL. Node: `analytics-filter.service.ts`
//! buildOrderWhere + recognisedCohortWhere. Fixed nullable binds:
//! $1 tenant, $2..$21 filter, $22 start, $23 end, $24 lifetime,
//! $25 strip.
use sqlx::Postgres;
use sqlx::postgres::PgArguments;
use sqlx::query::Query;

use super::cohort::CohortMode;
use super::dto::{FilterQuery, p8_enabled};

pub(crate) type PgQuery<'q> = Query<'q, Postgres, PgArguments>;

pub(crate) fn like_pattern(search: &str) -> String {
    let mut out = String::from("%");
    for c in search.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// Legacy fallback value for a canonical channel filter. Node
/// `LEGACY_CHANNEL_TO_V2[filters.channel]` — the record is
/// legacy->v2 indexed by the v2 value, so only WEBSITE/POS hit.
pub(crate) fn legacy_for_channel(channel: Option<&str>) -> Option<&'static str> {
    match channel {
        Some("WEBSITE") => Some("WEBSITE"),
        Some("POS") => Some("POS"),
        _ => None,
    }
}

/// Filter fragment over alias `o`; binds $2..=$21 in `bind_filter`.
/// $2 source $3 salesChannel $4 channel $5 legacyChannel
/// $6 channelEntity $7 sourceSlug $8 acquisitionType
/// $9 salesChannelType $10 storeId $11 showroomId $12 marketingChannel
/// $13 paymentMethod $14 productId $15 variantId $16 categoryId
/// $17 warehouseId $18 locationPattern $19 deliveryOutcome
/// $20 collectionStatus $21 marketingSource
pub(crate) fn filter_sql() -> String {
    "o.\"trashedAt\" IS NULL AND o.kind::text = 'SALE' \
     AND ($2::text IS NULL OR o.source::text = $2) \
     AND ($3::text IS NULL OR o.\"salesChannel\"::text = $3) \
     AND ($4::text IS NULL OR o.channel::text = $4 \
          OR ($5::text IS NOT NULL AND o.channel IS NULL \
              AND o.\"salesChannel\"::text = $5)) \
     AND ($6::text IS NULL OR o.\"channelEntity\" = $6) \
     AND ($7::text IS NULL OR o.\"sourceSlug\" = $7) \
     AND ($8::text IS NULL OR o.\"acquisitionType\"::text = $8) \
     AND ($9::text IS NULL OR o.\"salesChannelType\"::text = $9) \
     AND ($10::text IS NULL OR o.\"storeId\" = $10) \
     AND ($11::text IS NULL OR o.\"showroomId\" = $11) \
     AND ($12::text IS NULL OR o.\"marketingChannel\"::text = $12) \
     AND ($13::text IS NULL OR EXISTS (SELECT 1 FROM \"Payment\" pay \
          WHERE pay.tenant_id = $1::uuid AND pay.\"orderId\" = o.id \
          AND pay.\"gatewayCode\" = $13 AND pay.status::text = 'PAID')) \
     AND (($14::text IS NULL AND $15::text IS NULL AND $16::text IS NULL \
           AND $17::text IS NULL) \
          OR EXISTS (SELECT 1 FROM \"OrderItem\" oi \
          WHERE oi.tenant_id = $1::uuid AND oi.\"orderId\" = o.id \
          AND ($17::text IS NULL OR oi.\"sourceWarehouseId\" = $17) \
          AND (($14::text IS NULL AND $15::text IS NULL AND $16::text IS NULL) \
               OR ($14::text IS NOT NULL AND (oi.\"productId\" = $14 OR EXISTS \
                    (SELECT 1 FROM \"OrderItemComboComponent\" cc \
                     WHERE cc.tenant_id = $1::uuid AND cc.\"orderItemId\" = oi.id \
                     AND cc.\"productId\" = $14))) \
               OR ($15::text IS NOT NULL AND (oi.\"variantId\" = $15 OR EXISTS \
                    (SELECT 1 FROM \"OrderItemComboComponent\" cc \
                     WHERE cc.tenant_id = $1::uuid AND cc.\"orderItemId\" = oi.id \
                     AND cc.\"variantId\" = $15))) \
               OR ($16::text IS NOT NULL AND (EXISTS \
                    (SELECT 1 FROM \"Product\" pr WHERE pr.tenant_id = $1::uuid \
                     AND pr.id = oi.\"productId\" AND (pr.\"categoryId\" = $16 \
                     OR EXISTS (SELECT 1 FROM \"ProductCategory\" pc \
                     WHERE pc.tenant_id = $1::uuid AND pc.\"productId\" = pr.id \
                     AND pc.\"categoryId\" = $16))) \
                    OR EXISTS (SELECT 1 FROM \"OrderItemComboComponent\" cc \
                     JOIN \"Product\" pr ON pr.tenant_id = $1::uuid \
                     AND pr.id = cc.\"productId\" \
                     WHERE cc.tenant_id = $1::uuid AND cc.\"orderItemId\" = oi.id \
                     AND (pr.\"categoryId\" = $16 OR EXISTS \
                     (SELECT 1 FROM \"ProductCategory\" pc \
                     WHERE pc.tenant_id = $1::uuid AND pc.\"productId\" = pr.id \
                     AND pc.\"categoryId\" = $16)))))))) \
     AND ($18::text IS NULL OR o.\"customerCity\" ILIKE $18 \
          OR o.\"customerState\" ILIKE $18 OR o.\"customerZip\" ILIKE $18) \
     AND ($19::text IS NULL OR EXISTS (SELECT 1 FROM \"OrderStatus\" st \
          WHERE st.tenant_id = $1::uuid AND st.id = o.\"statusId\" AND ( \
          ($19 = 'delivered' AND st.name = 'Delivered') \
          OR ($19 = 'returned' AND st.name IN ('Returned','Damaged')) \
          OR ($19 = 'cancelled' AND st.name = 'Cancelled') \
          OR ($19 = 'in_fulfilment' AND st.name IN ('Pending','Payment Pending',\
              'Payment Verifying','Hold','Recall','No Response','Confirmed',\
              'Packed','Packing Hold','Shipping','Partial','Return Pending'))))) \
     AND ($20::text IS NULL \
          OR ($20 = 'online-collected' \
              AND o.\"paymentOptionType\"::text IN ('FULL_PAYMENT','PARTIAL_PAYMENT')) \
          OR ($20 = 'cod-unavailable' \
              AND (o.\"paymentOptionType\"::text = 'CASH_ON_DELIVERY' \
                   OR o.\"paymentOptionType\" IS NULL))) \
     AND ($21::text IS NULL \
          OR ($21 = 'unattributed' AND NOT EXISTS \
              (SELECT 1 FROM \"OrderAttribution\" oa \
               WHERE oa.tenant_id = $1::uuid AND oa.\"orderId\" = o.id)) \
          OR ($21 <> 'unattributed' AND (EXISTS \
              (SELECT 1 FROM \"OrderAttribution\" oa \
               JOIN \"MarketingCampaign\" mc ON mc.id = oa.\"campaignId\" \
               AND mc.tenant_id = $1::uuid \
               JOIN \"AdAccount\" aa ON aa.id = mc.\"adAccountId\" \
               AND aa.tenant_id = $1::uuid \
               JOIN \"MarketingConnection\" conn ON conn.id = aa.\"connectionId\" \
               AND conn.tenant_id = $1::uuid \
               JOIN \"MarketingPlatform\" mp ON mp.id = conn.\"platformId\" \
               WHERE oa.tenant_id = $1::uuid AND oa.\"orderId\" = o.id \
               AND mp.slug::text = $21) \
              OR EXISTS (SELECT 1 FROM \"MarketingSession\" ms \
               WHERE ms.tenant_id = $1::uuid AND ms.\"utmSource\" = $21 \
               AND ms.\"sessionToken\" = o.\"trackingSessionId\"))))"
        .to_string()
}

pub(crate) fn bind_filter<'q>(query: PgQuery<'q>, q: &FilterQuery) -> PgQuery<'q> {
    let p8 = p8_enabled();
    query
        .bind(q.source.clone())
        .bind(q.sales_channel.clone())
        .bind(q.channel.clone())
        .bind(legacy_for_channel(q.channel.as_deref()).map(str::to_string))
        .bind(q.channel_entity.clone())
        .bind(q.source_slug.clone())
        .bind(q.acquisition_type.clone())
        .bind(if p8 {
            q.sales_channel_type.clone()
        } else {
            None
        })
        .bind(if p8 { q.store_id.clone() } else { None })
        .bind(if p8 { q.showroom_id.clone() } else { None })
        .bind(if p8 {
            q.marketing_channel.clone()
        } else {
            None
        })
        .bind(q.payment_method.clone())
        .bind(q.product_id.clone())
        .bind(q.variant_id.clone())
        .bind(q.category_id.clone())
        .bind(q.warehouse_id.clone())
        .bind(q.location.as_deref().map(like_pattern))
        .bind(q.delivery_outcome.clone())
        .bind(q.collection_status.clone())
        .bind(q.marketing_source.clone())
}

/// Cohort date fragment; binds $22 start $23 end (timestamptz).
pub(crate) fn cohort_sql(mode: CohortMode) -> &'static str {
    match mode {
        CohortMode::All => "true",
        CohortMode::Recognised | CohortMode::RecognisedStrip | CohortMode::RecognisedLifetime => {
            "(CASE WHEN $24::boolean THEN o.\"revenueDate\" <= ($23::timestamptz AT TIME ZONE 'UTC') \
                   ELSE o.\"revenueDate\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
                    AND o.\"revenueDate\" <= ($23::timestamptz AT TIME ZONE 'UTC') END \
              OR (o.\"revenueDate\" IS NULL AND EXISTS (SELECT 1 FROM \"OrderStatus\" st \
                   WHERE st.tenant_id = $1::uuid AND st.id = o.\"statusId\" \
                   AND st.name = 'Partial')) \
              OR (o.\"revenueDate\" < ($22::timestamptz AT TIME ZONE 'UTC') \
                   AND EXISTS (SELECT 1 FROM \"OrderStatus\" st \
                   WHERE st.tenant_id = $1::uuid AND st.id = o.\"statusId\" \
                   AND st.name IN ('Returned','Damaged'))) \
              OR (o.\"revenueDate\" < ($22::timestamptz AT TIME ZONE 'UTC') \
                   AND EXISTS (SELECT 1 FROM \"Refund\" rf \
                   WHERE rf.tenant_id = $1::uuid AND rf.\"orderId\" = o.id \
                   AND rf.status = 'completed' AND ( \
                     (rf.\"processedAt\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
                      AND rf.\"processedAt\" <= ($23::timestamptz AT TIME ZONE 'UTC')) \
                     OR (rf.\"processedAt\" IS NULL \
                      AND rf.\"createdAt\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
                      AND rf.\"createdAt\" <= ($23::timestamptz AT TIME ZONE 'UTC'))))) \
              OR (o.\"revenueDate\" < ($22::timestamptz AT TIME ZONE 'UTC') \
                   AND EXISTS (SELECT 1 FROM \"Return\" rt \
                   WHERE rt.tenant_id = $1::uuid AND rt.\"orderId\" = o.id AND ( \
                     (rt.\"receivedAt\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
                      AND rt.\"receivedAt\" <= ($23::timestamptz AT TIME ZONE 'UTC')) \
                     OR (rt.\"stockReconciledAt\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
                      AND rt.\"stockReconciledAt\" <= ($23::timestamptz AT TIME ZONE 'UTC'))))) \
              OR ($25::boolean AND o.\"createdAt\" >= ($22::timestamptz AT TIME ZONE 'UTC') \
                   AND o.\"createdAt\" <= ($23::timestamptz AT TIME ZONE 'UTC')) \
              OR ($25::boolean AND o.\"revenueDate\" IS NULL \
                   AND EXISTS (SELECT 1 FROM \"OrderStatus\" st \
                   WHERE st.tenant_id = $1::uuid AND st.id = o.\"statusId\" \
                   AND st.name NOT IN ('Cancelled','Delivered','Returned','Damaged'))))"
        }
    }
}
